//! 工作库附件文件命名、路径校验、内容校验与原子落盘。
use kn_kernel::{KnError, KnResult};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use unicode_normalization::UnicodeNormalization;

pub(super) const MAX_ASSET_BYTES: u64 = 200 * 1024 * 1024;
const MAX_FILENAME_UNITS: usize = 80;
const MAX_FILENAME_BYTES: usize = 160;
const MAX_EXTENSION_UNITS: usize = 16;

pub(super) fn is_digest(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn storage(error: std::io::Error) -> KnError {
    KnError::Storage(error.to_string())
}

fn forbidden(ch: char) -> bool {
    matches!(
        ch,
        '\u{0}'..='\u{1f}' | '\u{7f}' | '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
    )
}

fn js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'
            | '\u{000a}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn trim_js(value: &str) -> &str {
    value.trim_matches(js_whitespace)
}

fn trim_suffix(value: &str) -> &str {
    value.trim_end_matches(['.', ' '])
}

fn trim_by_limit(text: &str, max_units: usize, max_bytes: usize) -> String {
    let mut out = String::new();
    let mut units = 0;
    let mut bytes = 0;
    for ch in text.chars() {
        let next_units = ch.len_utf16();
        let next_bytes = ch.len_utf8();
        if units + next_units > max_units || bytes + next_bytes > max_bytes {
            break;
        }
        out.push(ch);
        units += next_units;
        bytes += next_bytes;
    }
    out
}

fn reserved_device(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") {
        return true;
    }
    let suffix = stem
        .strip_prefix("com")
        .or_else(|| stem.strip_prefix("lpt"));
    suffix.is_some_and(|value| value.chars().count() == 1 && "123456789¹²³".contains(value))
}

fn safe_segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.ends_with(['.', ' '])
        && !name.chars().any(forbidden)
        && !reserved_device(name)
}

fn valid_extension(ext: &str) -> bool {
    let units: usize = ext.chars().map(char::len_utf16).sum();
    ext.starts_with('.')
        && (2..=MAX_EXTENSION_UNITS).contains(&units)
        && !ext.ends_with('.')
        && ext
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub(super) fn raw_filename(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or_default()
}

pub(super) fn safe_filename(raw: &str) -> String {
    let leaf = raw_filename(raw);
    let normalized: String = leaf.nfc().collect();
    let replaced: String = normalized
        .chars()
        .map(|ch| if forbidden(ch) { '_' } else { ch })
        .collect();
    let cleaned = trim_suffix(trim_js(&replaced));
    let dot = cleaned.rfind('.');
    let (mut raw_stem, mut ext) = match dot {
        Some(index) if index > 0 => (&cleaned[..index], &cleaned[index..]),
        Some(_) => ("", cleaned),
        None => (cleaned, ""),
    };
    if !valid_extension(ext) {
        raw_stem = cleaned;
        ext = "";
    }
    let max_stem_units = MAX_FILENAME_UNITS.saturating_sub(ext.len()).max(1);
    let max_stem_bytes = MAX_FILENAME_BYTES.saturating_sub(ext.len()).max(1);
    let mut stem = trim_by_limit(trim_js(raw_stem), max_stem_units, max_stem_bytes);
    stem = trim_suffix(&stem).to_owned();
    if stem.is_empty() || stem == "." || stem == ".." {
        stem = "file".into();
    }
    if reserved_device(&(stem.clone() + ext)) {
        stem = trim_by_limit(
            &stem,
            max_stem_units.saturating_sub(1).max(1),
            max_stem_bytes.saturating_sub(1).max(1),
        );
        stem = format!("_{}", trim_suffix(&stem));
    }
    let result = stem + ext;
    if safe_segment(&result) {
        result
    } else {
        "file".into()
    }
}

fn legacy(id: &str, name: &str) -> bool {
    name == id
        || name.strip_prefix(id).is_some_and(|suffix| {
            (2..=12).contains(&suffix.len())
                && suffix.starts_with('.')
                && !suffix.ends_with('.')
                && suffix
                    .bytes()
                    .all(|byte| byte == b'.' || byte.is_ascii_alphanumeric())
        })
}

pub(super) fn resolve(root: &Path, id: &str, relative: &str, size: u64) -> Option<PathBuf> {
    if !is_digest(id) {
        return None;
    }
    let parts: Vec<_> = relative.split(['/', '\\']).collect();
    match parts.as_slice() {
        [name] if legacy(id, name) => (),
        [prefix, name] if *prefix == &id[..2] && legacy(id, name) => (),
        [prefix, hash, name] if *prefix == &id[..2] && *hash == id && safe_segment(name) => (),
        _ => return None,
    }
    let mut file = root.to_path_buf();
    for part in std::iter::once("assets").chain(parts) {
        file.push(part);
        if fs::symlink_metadata(&file).ok()?.is_symlink() {
            return None;
        }
    }
    let meta = file.metadata().ok()?;
    (meta.is_file() && meta.len() == size).then_some(file)
}

fn digest_file(path: &Path, expected_size: Option<u64>) -> KnResult<(String, u64)> {
    let meta = fs::symlink_metadata(path).map_err(storage)?;
    if !meta.is_file() || meta.is_symlink() || meta.len() > MAX_ASSET_BYTES {
        return Err(KnError::InvalidInput("附件来源无效或过大".into()));
    }
    if expected_size.is_some_and(|size| size != meta.len()) {
        return Err(KnError::InvalidInput("附件大小与选择时不一致".into()));
    }
    let mut file = fs::File::open(path).map_err(storage)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 128 * 1024];
    let mut size = 0_u64;
    loop {
        let count = file.read(&mut buffer).map_err(storage)?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > MAX_ASSET_BYTES {
            return Err(KnError::InvalidInput("附件过大".into()));
        }
        hasher.update(&buffer[..count]);
    }
    Ok((
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
        size,
    ))
}

pub(super) fn verify_source(path: &Path, expected_size: Option<u64>) -> KnResult<(String, u64)> {
    digest_file(path, expected_size)
}

fn verified_file(path: &Path, id: &str, size: u64) -> bool {
    digest_file(path, Some(size))
        .is_ok_and(|(actual, actual_size)| actual == id && actual_size == size && is_digest(id))
}

fn real_dir(path: &Path) -> KnResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !meta.is_symlink() => Ok(()),
        Ok(_) => Err(KnError::Storage("附件目录结构无效".into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(storage)
        }
        Err(error) => Err(storage(error)),
    }
}

fn stage_copy(source: &Path, target: &Path, id: &str) -> KnResult<u64> {
    let meta = fs::symlink_metadata(source).map_err(storage)?;
    if !meta.is_file() || meta.is_symlink() || meta.len() > MAX_ASSET_BYTES {
        return Err(KnError::InvalidInput("附件来源无效或过大".into()));
    }
    let temporary = target.with_file_name(format!(".{id}.{}.part", uuid::Uuid::now_v7()));
    let result = (|| {
        let mut input = fs::File::open(source).map_err(storage)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(storage)?;
        let mut hasher = Sha256::new();
        let mut buffer = [0_u8; 128 * 1024];
        let mut size = 0_u64;
        loop {
            let count = input.read(&mut buffer).map_err(storage)?;
            if count == 0 {
                break;
            }
            size += count as u64;
            if size > MAX_ASSET_BYTES {
                return Err(KnError::InvalidInput("附件过大".into()));
            }
            hasher.update(&buffer[..count]);
            output.write_all(&buffer[..count]).map_err(storage)?;
        }
        output.sync_all().map_err(storage)?;
        let actual: String = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if actual != id {
            return Err(KnError::InvalidInput("附件内容与文件标记不一致".into()));
        }
        fs::rename(&temporary, target).map_err(storage)?;
        Ok(size)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(super) fn store(
    root: &Path,
    id: &str,
    filename: &str,
    source: &Path,
    size: u64,
) -> KnResult<(String, bool)> {
    let assets = root.join("assets");
    real_dir(&assets)?;
    let prefix = assets.join(&id[..2]);
    real_dir(&prefix)?;
    let folder = prefix.join(id);
    real_dir(&folder)?;
    let leaf = safe_filename(filename);
    let target = folder.join(&leaf);
    let created = match fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_file() && !meta.is_symlink() => {
            if !verified_file(&target, id, size) {
                return Err(KnError::Storage("同名附件文件校验失败".into()));
            }
            false
        }
        Ok(_) => return Err(KnError::Storage("附件目标结构无效".into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let copied = stage_copy(source, &target, id)?;
            if copied != size || !verified_file(&target, id, copied) {
                let _ = fs::remove_file(&target);
                return Err(KnError::Storage("附件写入校验失败".into()));
            }
            true
        }
        Err(error) => return Err(storage(error)),
    };
    Ok((format!("{}/{}/{}", &id[..2], id, leaf), created))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_filename_matches_desktop_contract() {
        let cases = [
            ("Cafe\u{301}.pdf", "Café.pdf"),
            ("CON.mp4", "_CON.mp4"),
            ("nul", "_nul"),
            ("report.pdf...  ", "report.pdf"),
            ("???", "___"),
            ("...", "file"),
            (".secret", "file.secret"),
            ("a.b.c", "a.b.c"),
            ("COM¹.txt", "_COM¹.txt"),
            ("LPT³", "_LPT³"),
            ("x.abcdefghijklmnopq", "x.abcdefghijklmnopq"),
            ("文件夹/图 1.png", "图 1.png"),
            ("\u{85}abc\u{85}", "\u{85}abc\u{85}"),
            ("\u{feff}abc\u{feff}", "abc"),
        ];
        for (input, expected) in cases {
            assert_eq!(safe_filename(input), expected, "{input:?}");
        }
        let long = safe_filename(&("超长视频课程标题".repeat(30) + ".mp4"));
        assert!(long.ends_with(".mp4"));
        assert!(long.encode_utf16().count() <= MAX_FILENAME_UNITS);
        assert!(long.len() <= MAX_FILENAME_BYTES);
    }
}
