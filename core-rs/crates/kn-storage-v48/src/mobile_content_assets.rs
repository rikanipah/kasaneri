//! 内容同步附件分块纯计划：分片字段与 base64 校验、偏移推进、续传与完成前校验、读取分块，与桌面规则逐字段一致。
use crate::mobile_conflict_decision_read::js_to_number;
use crate::mobile_content_receive_validate::is_version_id;
use crate::mobile_content_write::{js_safe_integer, number_json};
use kn_kernel::KnResult;
use serde_json::{json, Value};

const CHUNK_SIZE: usize = 256 * 1024;
const MAX_DATA_CHARS: usize = CHUNK_SIZE.div_ceil(3) * 4;
const MAX_FILENAME_UNITS: usize = 255;
const MAX_MIME_UNITS: usize = 127;
const PARTIAL_RETENTION_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;

/// 附件分块纯计划统一分发：续传、接收、完成校验与读取分块，未命中返回 None。
pub fn plan_content_assets_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planContentAssetResume" => Some(plan_content_asset_resume(args)),
        "planContentAssetReceive" => Some(plan_content_asset_receive(args)),
        "planContentAssetVerify" => Some(plan_content_asset_verify(args)),
        "planContentAssetRead" => Some(plan_content_asset_read(args)),
        _ => None,
    }
}

/// 对齐 JS 真值判定：用于判断续传元信息是否存在。
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 对齐 JS `Number(value) || 0`：非有限与零统一归零。
fn number_or_zero(value: f64) -> f64 {
    if value.is_finite() && value != 0.0 {
        value
    } else {
        0.0
    }
}

/// 严格解码标准 base64 并核对尾部补零位，等价于 `Buffer.from(data,'base64').toString('base64') === data`。
fn decode_canonical_base64(text: &str) -> Option<Vec<u8>> {
    fn sextet(byte: u8) -> Option<u32> {
        match byte {
            b'A'..=b'Z' => Some(u32::from(byte - b'A')),
            b'a'..=b'z' => Some(u32::from(byte - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(byte - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let blocks = bytes.len() / 4;
    let mut out = Vec::with_capacity(blocks * 3);
    for (index, block) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let pad = match (block[2], block[3]) {
            (b'=', b'=') => 2,
            (_, b'=') => 1,
            _ => 0,
        };
        if pad > 0 && index + 1 != blocks {
            return None;
        }
        let a = sextet(block[0])?;
        let b = sextet(block[1])?;
        let c = if pad == 2 { 0 } else { sextet(block[2])? };
        let d = if pad > 0 { 0 } else { sextet(block[3])? };
        if (pad == 1 && c & 0b11 != 0) || (pad == 2 && b & 0b1111 != 0) {
            return None;
        }
        let triple = (a << 18) | (b << 12) | (c << 6) | d;
        out.push((triple >> 16) as u8);
        if pad < 2 {
            out.push((triple >> 8) as u8);
        }
        if pad < 1 {
            out.push(triple as u8);
        }
    }
    Some(out)
}

/// 对齐 `/^[a-z0-9][a-z0-9!#$&^_.+-]*$/iu`：含 Unicode 简单折叠（K→k、ſ→s）。
fn mime_char_ok(ch: char, first: bool) -> bool {
    let folded = match ch {
        '\u{212A}' => 'k',
        '\u{017F}' => 's',
        other => other.to_ascii_lowercase(),
    };
    let alnum = folded.is_ascii_lowercase() || folded.is_ascii_digit();
    if first {
        alnum
    } else {
        alnum || matches!(folded, '!' | '#' | '$' | '&' | '^' | '_' | '.' | '+' | '-')
    }
}

fn mime_body_ok(body: &str) -> bool {
    let mut parts = body.split('/');
    let (Some(kind), Some(sub), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let segment_ok = |segment: &str| {
        let mut chars = segment.chars();
        match chars.next() {
            Some(first) if mime_char_ok(first, true) => chars.all(|ch| mime_char_ok(ch, false)),
            _ => false,
        }
    };
    segment_ok(kind) && segment_ok(sub)
}

/// 与 JS 正则一致：整串须由两段合法字符组成，不接受末尾换行。
fn valid_mime(mime: &str) -> bool {
    mime_body_ok(mime)
}

struct Chunk<'a> {
    filename: &'a str,
    mime: &'a str,
    size: i64,
    offset: i64,
    data: &'a str,
}

fn valid_chunk<'a>(args: &'a Value) -> Option<Chunk<'a>> {
    let id_ok = args
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(is_version_id);
    let chunk = args.get("chunk")?.as_object()?;
    let filename = chunk.get("filename")?.as_str()?;
    let mime = chunk.get("mime")?.as_str()?;
    let data = chunk.get("data")?.as_str()?;
    let size = js_safe_integer(chunk.get("size"))?;
    let offset = js_safe_integer(chunk.get("offset"))?;
    let filename_ok = !filename.is_empty()
        && filename.encode_utf16().count() <= MAX_FILENAME_UNITS
        && !filename
            .chars()
            .any(|ch| (ch as u32) <= 0x1f || ch == '\u{7f}' || ch == '/' || ch == '\\');
    let mime_ok = mime.encode_utf16().count() <= MAX_MIME_UNITS && valid_mime(mime);
    let data_ok = data.encode_utf16().count() <= MAX_DATA_CHARS;
    if !id_ok || !filename_ok || !mime_ok || !data_ok || size < 0 || offset < 0 || offset > size {
        return None;
    }
    Some(Chunk {
        filename,
        mime,
        size,
        offset,
        data,
    })
}

fn js_number_eq(value: Option<&Value>, expected: i64) -> bool {
    value.and_then(Value::as_f64) == Some(expected as f64)
}

/// 首片到达时判断能否续用半截文件与元信息：偏移、大小、文件名、mime 均严格一致且临时文件存在。
fn resumable(args: &Value, chunk: &Chunk<'_>) -> bool {
    let Some(meta) = args.get("meta").and_then(Value::as_object) else {
        return false;
    };
    let partial_exists = args
        .get("partialExists")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    partial_exists
        && js_number_eq(meta.get("offset"), chunk.offset)
        && js_number_eq(meta.get("size"), chunk.size)
        && meta.get("filename").and_then(Value::as_str) == Some(chunk.filename)
        && meta.get("mime").and_then(Value::as_str) == Some(chunk.mime)
}

fn receive_failure(reason: &str, clear: bool) -> Value {
    json!({"ok": false, "reason": reason, "clear": clear})
}

/// 接收计划：校验分片字段与规范 base64，判定新开/续传/追加，推进偏移并给出完成前校验来源。
pub fn plan_content_asset_receive(args: &Value) -> KnResult<Value> {
    let Some(chunk) = valid_chunk(args) else {
        return Ok(receive_failure("invalidChunk", false));
    };
    let Some(bytes) = decode_canonical_base64(chunk.data) else {
        return Ok(receive_failure("badLength", false));
    };
    let expected = (chunk.size - chunk.offset).min(CHUNK_SIZE as i64) as usize;
    if bytes.len() != expected || (bytes.is_empty() && chunk.size != 0) {
        return Ok(receive_failure("badLength", false));
    }
    let (action, has_hash) = match args.get("transfer").filter(|value| value.is_object()) {
        Some(transfer) => {
            let same = js_number_eq(transfer.get("offset"), chunk.offset)
                && js_number_eq(transfer.get("size"), chunk.size)
                && transfer.get("filename").and_then(Value::as_str) == Some(chunk.filename)
                && transfer.get("mime").and_then(Value::as_str) == Some(chunk.mime);
            if !same {
                return Ok(receive_failure("changed", false));
            }
            let has_hash = transfer
                .get("hasHash")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            ("append", has_hash)
        }
        None => {
            let resuming = chunk.offset > 0 && resumable(args, &chunk);
            if chunk.offset != 0 && !resuming {
                return Ok(receive_failure("changed", true));
            }
            if resuming {
                ("resume", false)
            } else {
                ("start", true)
            }
        }
    };
    let next_offset = chunk.offset + bytes.len() as i64;
    let done = next_offset >= chunk.size;
    let verify = if !done {
        Value::Null
    } else if has_hash {
        json!("digest")
    } else {
        json!("file")
    };
    Ok(json!({
        "ok": true,
        "action": action,
        "nextOffset": next_offset,
        "done": done,
        "verify": verify,
    }))
}

/// 完成前摘要校验：摘要须为与版本号一致的 64 位小写十六进制。
pub fn plan_content_asset_verify(args: &Value) -> KnResult<Value> {
    let id = args.get("id").and_then(Value::as_str);
    let digest = args.get("digest").and_then(Value::as_str);
    let ok = matches!((id, digest), (Some(id), Some(digest)) if is_version_id(id) && digest == id);
    Ok(json!({"ok": ok}))
}

/// 读取分块计划：校验偏移并给出本块应读字节数。
pub fn plan_content_asset_read(args: &Value) -> KnResult<Value> {
    let size = js_safe_integer(args.get("size")).filter(|value| *value >= 0);
    let offset = js_safe_integer(args.get("offset"));
    match (offset, size) {
        (Some(offset), Some(size)) if offset >= 0 && offset <= size => {
            let length = (size - offset).min(CHUNK_SIZE as i64);
            Ok(json!({"ok": true, "length": length}))
        }
        _ => Ok(json!({"ok": false})),
    }
}

/// 续传计划：按元信息时效、临时文件状态决定清空、整文件校验收尾或从断点继续。
pub fn plan_content_asset_resume(args: &Value) -> KnResult<Value> {
    let id_ok = args
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(is_version_id);
    if !id_ok {
        return Ok(json!({"action": "none"}));
    }
    let Some(meta) = args.get("meta").filter(|value| js_truthy(value)) else {
        return Ok(json!({"action": "none"}));
    };
    let now = js_to_number(args.get("now"));
    let updated = number_or_zero(js_to_number(meta.get("updatedAt")));
    if now - updated > PARTIAL_RETENTION_MS {
        return Ok(json!({"action": "clear"}));
    }
    let file = args.get("file");
    let is_file = file
        .and_then(|value| value.get("isFile"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !is_file {
        return Ok(json!({"action": "clear"}));
    }
    let file_size = js_to_number(file.and_then(|value| value.get("size")));
    if meta.get("size").and_then(Value::as_f64) == Some(file_size) {
        return Ok(json!({"action": "hash"}));
    }
    let offset_matches = meta.get("offset").and_then(Value::as_f64) == Some(file_size);
    let size_number = js_to_number(meta.get("size"));
    if !offset_matches || file_size > size_number {
        return Ok(json!({"action": "clear"}));
    }
    Ok(json!({
        "action": "resume",
        "offset": number_json(number_or_zero(js_to_number(meta.get("offset")))),
        "size": number_json(number_or_zero(size_number)),
    }))
}

#[cfg(test)]
#[path = "mobile_content_assets_tests.rs"]
mod tests;
