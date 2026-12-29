//! 挂载端内容同步附件分块收发单元测试：分块接收、续传、读取与校验失败清理。
use super::*;
use crate::connection::LibraryConn;
use crate::mobile::call_with_version;
use kn_kernel::KnError;
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;

fn fake_hash(_args: &Value) -> KnResult<Value> {
    Err(KnError::InvalidInput("未使用".into()))
}

fn op(db: &mut Connection, name: &str, args: Value) -> KnResult<Value> {
    call_with_version(db, name, args, fake_hash)
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn chunk(size: usize, filename: &str, offset: usize, data: &[u8]) -> Value {
    json!({
        "filename": filename,
        "mime": "image/png",
        "size": size,
        "offset": offset,
        "data": base64_encode(data),
    })
}

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-assets-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn asset_paths(db: &Connection, id: &str) -> TR<(PathBuf, PathBuf)> {
    let assets = root_of(db).ok_or("缺少根目录")?.join("assets");
    fs::create_dir_all(&assets)?;
    Ok((
        assets.join(format!(".sync-{id}.partial")),
        assets.join(format!(".sync-{id}.partial.json")),
    ))
}

// Windows 非特权环境不能创建符号链接（1314），改用真实目录 junction 建立等效路径；
// 目录 junction 目标必须是目录，因此用「外层目录 junction + 内部普通文件」构造
// 与 `<root>/assets/.sync-<id>.partial` 完全相同的实际路径来触发真实断言。
#[cfg(windows)]
fn make_junction(link: &Path, target: &Path) -> TR<()> {
    let target = fs::canonicalize(target)?;
    let link = if link.is_absolute() {
        link.to_path_buf()
    } else {
        std::env::current_dir()?.join(link)
    };
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .output()?;
    if !output.status.success() {
        return Err(format!(
            "mklink /J 失败: {}",
            String::from_utf8_lossy(&output.stdout)
        )
        .into());
    }
    Ok(())
}

#[cfg(windows)]
fn remove_junction(link: &Path) {
    // 标准库 remove_dir 仅删除 junction 重解析点本身，不递归目标目录。
    let _ = fs::remove_dir(link);
}

#[cfg(unix)]
fn symlink(original: &Path, link: &Path) -> TR<()> {
    std::os::unix::fs::symlink(original, link)?;
    Ok(())
}

#[cfg(windows)]
fn symlink(original: &Path, link: &Path) -> TR<()> {
    let result = if original.is_dir() {
        std::os::windows::fs::symlink_dir(original, link)
    } else {
        std::os::windows::fs::symlink_file(original, link)
    };
    match result {
        Ok(()) => Ok(()),
        // 无特权时由调用方走 junction 等效路径分支。
        Err(error) if error.raw_os_error() == Some(1314) => Err(error.into()),
        Err(error) => Err(error.into()),
    }
}

// 在 assets 目录下以真实目录 junction 建立与 `path` 完全相同的等效文件路径，
// 返回 (外部目标普通文件, 清理闭包)。
#[cfg(windows)]
fn junction_backed_file(path: &Path, contents: &[u8]) -> TR<(PathBuf, impl FnOnce())> {
    let parent = path.parent().ok_or("缺少父目录")?;
    fs::create_dir_all(parent)?;
    let holder = parent.join(format!(".kn-probe-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&holder)?;
    let target = holder.join("outside.bin");
    fs::write(&target, contents)?;
    make_junction(path, &holder)?;
    let link = path.to_path_buf();
    let cleanup = move || {
        remove_junction(&link);
        let _ = fs::remove_dir_all(&holder);
    };
    Ok((target, cleanup))
}

#[test]
fn receive_in_chunks_resume_and_read_back() -> TR<()> {
    run(|db| {
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let id = digest(&bytes);
        let half = 262_144usize;
        let first = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", 0, &bytes[..half])}),
        )?;
        assert_eq!(first["done"], false);
        assert_eq!(first["nextOffset"], half as i64);

        let resumed = op(db, "mobileContentAssetResume", json!({"id": id}))?;
        assert_eq!(resumed["offset"], half as i64);
        assert_eq!(resumed["size"], bytes.len() as i64);
        op(db, "mobileContentAssetAbort", json!({"id": id}))?;

        let second = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", half, &bytes[half..])}),
        )?;
        assert_eq!(second["done"], true);
        assert_eq!(second["nextOffset"], bytes.len() as i64);

        let read = op(db, "mobileContentAssetRead", json!({"id": id, "offset": 0}))?;
        assert_eq!(read["filename"], "pic.png");
        assert_eq!(read["mime"], "image/png");
        assert_eq!(read["size"], bytes.len() as i64);
        assert_eq!(
            read["data"].as_str(),
            Some(base64_encode(&bytes[..262_144]).as_str())
        );
        let tail = op(
            db,
            "mobileContentAssetRead",
            json!({"id": id, "offset": 262_144}),
        )?;
        assert_eq!(tail["offset"], 262_144);
        assert_eq!(
            tail["data"].as_str(),
            Some(base64_encode(&bytes[262_144..]).as_str())
        );

        // 完成后可续传查询为空、无残留临时分片，资源已登记。
        let again = op(db, "mobileContentAssetResume", json!({"id": id}))?;
        assert_eq!(again, Value::Null);
        let count: i64 = db.query_row("SELECT count(*) FROM assets WHERE id=?1", [&id], |r| {
            r.get(0)
        })?;
        assert_eq!(count, 1);
        Ok(())
    })
}

#[test]
fn bad_digest_and_offset_change_are_rejected() -> TR<()> {
    run(|db| {
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 199) as u8).collect();
        let id = digest(&bytes);
        let wrong = "a".repeat(64);
        let partial = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": wrong, "chunk": chunk(bytes.len(), "x.bin", 0, &bytes[..262_144])}),
        )?;
        assert_eq!(partial["done"], false);
        let err = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": wrong, "chunk": chunk(bytes.len(), "x.bin", 262_144, &bytes[262_144..])}),
        )
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default();
        assert!(err.contains("校验失败"), "{err}");
        let leftover = op(db, "mobileContentAssetResume", json!({"id": wrong}))?;
        assert_eq!(leftover, Value::Null);

        let first = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "x.bin", 0, &bytes[..262_144])}),
        )?;
        assert_eq!(first["nextOffset"], 262_144);
        let changed = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "x.bin", 0, &bytes[262_144..])}),
        );
        assert!(changed.is_err());
        let bad = op(db, "mobileContentAssetRead", json!({"id": id, "offset": 0}))?;
        assert_eq!(bad, Value::Null);
        Ok(())
    })
}

#[test]
fn truncated_partial_is_not_resumed_from_meta() -> TR<()> {
    run(|db| {
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 211) as u8).collect();
        let id = digest(&bytes);
        let half = 262_144usize;
        op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", 0, &bytes[..half])}),
        )?;
        let (partial, _) = asset_paths(db, &id)?;
        // 元信息仍声称已收到 half，实际文件被截断。
        fs::write(&partial, &bytes[..half - 16])?;
        let resumed = op(db, "mobileContentAssetResume", json!({"id": id}))?;
        assert_eq!(resumed, Value::Null);
        assert!(!partial.exists());
        let restart = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", 0, &bytes[..half])}),
        )?;
        assert_eq!(restart["nextOffset"], half as i64);
        let second = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", half, &bytes[half..])}),
        )?;
        assert_eq!(second["done"], true);
        let read = op(db, "mobileContentAssetRead", json!({"id": id, "offset": 0}))?;
        assert_eq!(
            read["data"].as_str(),
            Some(base64_encode(&bytes[..half]).as_str())
        );
        Ok(())
    })
}

#[test]
fn linked_partial_and_meta_are_rejected() -> TR<()> {
    run(|db| {
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 223) as u8).collect();
        let id = digest(&bytes);
        let half = 262_144usize;
        let (partial, meta) = asset_paths(db, &id)?;
        let root = root_of(db).ok_or("缺少根目录")?;
        let outside = root.join("outside.bin");
        fs::write(&outside, &bytes[..half])?;
        let (target_file, mut cleanup_partial, used_junction);
        match symlink(&outside, &partial) {
            Ok(()) => {
                target_file = outside.clone();
                cleanup_partial = None::<Box<dyn FnOnce()>>;
                used_junction = false;
            }
            Err(_) => {
                #[cfg(windows)]
                {
                    let (target, cleanup) = junction_backed_file(&partial, &bytes[..half])?;
                    target_file = target;
                    cleanup_partial = Some(Box::new(cleanup));
                    used_junction = true;
                }
                #[cfg(not(windows))]
                {
                    return Err("非 Windows 符号链接创建失败".into());
                }
            }
        }
        let mut check_partial = || -> TR<()> {
            assert!(op(db, "mobileContentAssetResume", json!({"id": id}))?.is_null());
            assert!(partial.symlink_metadata().is_ok());
            assert_eq!(fs::metadata(&target_file)?.len(), half as u64);
            let err = op(
                db,
                "mobileContentAssetReceive",
                json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", 0, &bytes[..half])}),
            )
            .err()
            .map(|e| e.to_string())
            .unwrap_or_default();
            assert!(
                err.contains("临时分片路径无效"),
                "junction={used_junction}, err={err}"
            );
            assert_eq!(fs::metadata(&target_file)?.len(), half as u64);
            Ok(())
        };
        check_partial()?;
        if let Some(cleanup) = cleanup_partial.take() {
            cleanup();
        } else {
            // 第二个场景只保留元信息链接，避免分片链接先触发拒绝。
            fs::remove_file(&partial)?;
        }
        assert_eq!(fs::read(&outside)?, &bytes[..half]);

        let meta_target = root.join("outside.json");
        fs::write(&meta_target, "{}")?;
        let (meta_outside, cleanup_meta);
        match symlink(&meta_target, &meta) {
            Ok(()) => {
                meta_outside = meta_target.clone();
                cleanup_meta = None::<Box<dyn FnOnce()>>;
            }
            Err(_) => {
                #[cfg(windows)]
                {
                    let (target, cleanup) = junction_backed_file(&meta, b"{}")?;
                    meta_outside = target;
                    cleanup_meta = Some(Box::new(cleanup));
                }
                #[cfg(not(windows))]
                {
                    return Err("非 Windows 符号链接创建失败".into());
                }
            }
        }
        assert!(op(db, "mobileContentAssetResume", json!({"id": id}))?.is_null());
        let err = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", 0, &bytes[..half])}),
        )
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default();
        assert!(err.contains("续传元信息路径无效"), "{err}");
        assert_eq!(fs::read_to_string(&meta_outside)?, "{}");
        if let Some(cleanup) = cleanup_meta {
            cleanup();
        }
        Ok(())
    })
}

#[test]
fn linked_assets_directory_is_rejected() -> TR<()> {
    run(|db| {
        let bytes = b"symlinked-assets-dir".to_vec();
        let id = digest(&bytes);
        let root = root_of(db).ok_or("缺少根目录")?;
        let real_assets = root.join("real-assets");
        fs::create_dir(&real_assets)?;
        fs::write(real_assets.join("keep.txt"), "keep")?;
        match symlink(&real_assets, &root.join("assets")) {
            Ok(()) => {}
            Err(_) => {
                #[cfg(windows)]
                make_junction(&root.join("assets"), &real_assets)?;
                #[cfg(not(windows))]
                return Err("非 Windows 符号链接创建失败".into());
            }
        }
        let err = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "a.bin", 0, &bytes)}),
        )
        .err()
        .map(|e| e.to_string())
        .unwrap_or_default();
        assert!(err.contains("附件目录结构无效"), "{err}");
        assert_eq!(fs::read_dir(&real_assets)?.count(), 1);
        assert_eq!(fs::read_to_string(real_assets.join("keep.txt"))?, "keep");
        #[cfg(windows)]
        remove_junction(&root.join("assets"));
        Ok(())
    })
}

#[test]
fn resume_does_not_follow_linked_assets_parent() -> TR<()> {
    run(|db| {
        let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 193) as u8).collect();
        let id = digest(&bytes);
        let half = 262_144usize;
        let first = op(
            db,
            "mobileContentAssetReceive",
            json!({"id": id, "chunk": chunk(bytes.len(), "pic.png", 0, &bytes[..half])}),
        )?;
        assert_eq!(first["nextOffset"], half as i64);

        // 将 assets 整体替换为指向外部目录的 junction，再触发 resume 清理。
        let (partial, meta) = asset_paths(db, &id)?;
        assert!(partial.is_file());
        assert!(meta.is_file());
        let assets = root_of(db).ok_or("缺少根目录")?.join("assets");
        let outside = root_of(db).ok_or("缺少根目录")?.join("outside-assets");
        fs::create_dir(&outside)?;
        fs::write(outside.join("outside-data.bin"), b"OUTSIDE")?;
        fs::remove_dir_all(&assets)?;
        #[cfg(windows)]
        make_junction(&assets, &outside)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &assets)?;

        let resumed = op(db, "mobileContentAssetResume", json!({"id": id}))?;
        assert_eq!(resumed, Value::Null);
        assert_eq!(fs::read_dir(&outside)?.count(), 1);
        assert_eq!(
            fs::read_to_string(outside.join("outside-data.bin"))?,
            "OUTSIDE"
        );
        #[cfg(windows)]
        remove_junction(&assets);
        Ok(())
    })
}
