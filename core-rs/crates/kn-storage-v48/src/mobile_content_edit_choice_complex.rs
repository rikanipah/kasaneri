//! 内容编辑选择图片标记扫描：围栏/行内片段/转义处理与正反两区整卡校验，与桌面 complexImageMarkers 一致。
use crate::mobile_content_edit_choice_markers::{
    parse_complex_marker, valid_anchor, Marker, MAX_CARD_IMAGES,
};
use crate::mobile_content_store::js_trim;
use serde_json::Value;

/// 单字符简单大小写折叠，与 JS 非 unicode 忽略大小写正则一致：s/S/ſ 等价，其余 ASCII 字母按小写。
fn char_folds(pattern: char, candidate: char) -> bool {
    if pattern == 's' {
        matches!(candidate, 's' | 'S' | '\u{017F}')
    } else if pattern.is_ascii_lowercase() {
        candidate.to_ascii_lowercase() == pattern
    } else {
        candidate == pattern
    }
}

fn ci_contains(hay: &str, needle: &str) -> bool {
    let pattern: Vec<char> = needle.chars().collect();
    let chars: Vec<char> = hay.chars().collect();
    if pattern.is_empty() {
        return true;
    }
    if pattern.len() > chars.len() {
        return false;
    }
    (0..=chars.len() - pattern.len()).any(|start| {
        pattern
            .iter()
            .enumerate()
            .all(|(i, p)| char_folds(*p, chars[start + i]))
    })
}

fn fold_lower(candidate: char) -> Option<char> {
    if candidate.is_ascii_alphabetic() {
        Some(candidate.to_ascii_lowercase())
    } else if candidate == '\u{017F}' {
        Some('s')
    } else {
        None
    }
}

/// 对齐 `&(?:#|[a-z]+;)`（忽略大小写）。
fn has_amp_entity(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    for (i, ch) in chars.iter().enumerate() {
        if *ch != '&' {
            continue;
        }
        if chars.get(i + 1) == Some(&'#') {
            return true;
        }
        let mut j = i + 1;
        while chars.get(j).is_some_and(|c| fold_lower(*c).is_some()) {
            j += 1;
        }
        if j > i + 1 && chars.get(j) == Some(&';') {
            return true;
        }
    }
    false
}

pub(crate) fn occlusion_word(text: &str) -> bool {
    ci_contains(text, "ir-mask") || ci_contains(text, "ir-boxes")
}

fn raw_forbidden(text: &str) -> bool {
    text.contains('\u{FFFC}')
        || text.contains('\u{E000}')
        || text.contains('\u{E001}')
        || has_amp_entity(text)
}

fn complex_test(text: &str) -> bool {
    if text.chars().any(|c| {
        matches!(
            c,
            '\u{FFFC}' | '<' | '>' | '`' | '\\' | '$' | '[' | ']' | '\u{E000}' | '\u{E001}'
        )
    }) || text.contains("~~~")
        || occlusion_word(text)
        || has_amp_entity(text)
        || [
            "http:",
            "https:",
            "file:",
            "data:",
            "javascript:",
            "blob:",
            "content:",
        ]
        .iter()
        .any(|prefix| ci_contains(text, prefix))
    {
        return true;
    }
    let spaces = text.bytes().take_while(|b| *b == b' ').count();
    spaces >= 4 || (spaces <= 3 && text.as_bytes().get(spaces) == Some(&b'\t'))
}

fn class_run(line: &str, start: usize) -> usize {
    let bytes = line.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'_' | b'{'
                    | b'}'
                    | b'^'
                    | b'\\'
                    | b'+'
                    | b'*'
                    | b'/'
                    | b'('
                    | b')'
                    | b','
                    | b'.'
                    | b'='
                    | b':'
                    | b' '
                    | b'|'
                    | b'-'
            )
        {
            i += 1;
        } else {
            break;
        }
    }
    i - start
}

fn link_text_run(line: &str, start: usize) -> Option<usize> {
    let mut units = 0usize;
    let mut bytes = 0usize;
    for ch in line[start..].chars() {
        if matches!(ch, '[' | ']' | '\\' | '`' | '$' | '<' | '>' | '!') {
            break;
        }
        units += ch.len_utf16();
        bytes += ch.len_utf8();
    }
    (1..=128).contains(&units).then_some(bytes)
}

fn url_run(text: &str) -> usize {
    text.bytes()
        .take_while(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    *b,
                    b'_' | b'.' | b'/' | b'#' | b'?' | b'=' | b':' | b'+' | b'-'
                )
        })
        .count()
}

fn embed_token_end(line: &str, pos: usize) -> Option<usize> {
    let rest = line.get(pos..)?.strip_prefix("![[asset:")?;
    if rest.len() < 64
        || !rest.as_bytes()[..64]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
    {
        return None;
    }
    let tail = &rest.as_bytes()[64..];
    let mut i = 0usize;
    if tail.first() == Some(&b'|') {
        i = 1;
        while i < tail.len() && !matches!(tail[i], b']' | b'\r' | b'\n') {
            i += 1;
        }
    }
    if tail.get(i) == Some(&b']') && tail.get(i + 1) == Some(&b']') {
        Some(pos + 9 + 64 + i + 2)
    } else {
        None
    }
}

fn try_span(line: &str, pos: usize) -> Option<usize> {
    match line[pos..].chars().next()? {
        '`' => {
            let mut has_content = false;
            for (off, ch) in line[pos + 1..].char_indices() {
                if ch == '`' {
                    return has_content.then_some(pos + 1 + off + 1);
                }
                if ch == '\r' || ch == '\n' {
                    return None;
                }
                has_content = true;
            }
            None
        }
        '$' => {
            let after = &line[pos + 1..];
            if after.starts_with('$') {
                let start = pos + 2;
                let run = class_run(line, start);
                if (1..=512).contains(&run) && line[start + run..].starts_with("$$") {
                    return Some(start + run + 2);
                }
            }
            let start = pos + 1;
            let run = class_run(line, start);
            if (1..=512).contains(&run) && line[start + run..].starts_with('$') {
                return Some(start + run + 1);
            }
            None
        }
        '[' => {
            if pos > 0 && line[..pos].ends_with('!') {
                return None;
            }
            let start = pos + 1;
            let run = link_text_run(line, start)?;
            let after = &line[start + run..];
            let body = after.strip_prefix("](")?;
            let scheme = if body.starts_with("https://") {
                8
            } else if body.starts_with("http://") {
                7
            } else if body.starts_with('#') {
                1
            } else {
                return None;
            };
            let url = &body[scheme..];
            let url_len = url_run(url);
            if (1..=512).contains(&url_len) && url.as_bytes().get(url_len) == Some(&b')') {
                Some(start + run + 2 + scheme + url_len + 1)
            } else {
                None
            }
        }
        '\\' => embed_token_end(line, pos + 1),
        '!' => embed_token_end(line, pos),
        _ => None,
    }
}

fn split_lines(raw: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = raw.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                out.push(&raw[start..i]);
                i += if bytes.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = i;
            }
            b'\n' => {
                out.push(&raw[start..i]);
                i += 1;
                start = i;
            }
            _ => i += 1,
        }
    }
    out.push(&raw[start..]);
    out
}

fn leading_spaces(line: &str) -> Option<usize> {
    let count = line.bytes().take_while(|b| *b == b' ').count();
    (count <= 3).then_some(count)
}

fn closing_delimiter(line: &str) -> Option<&'static str> {
    let rest = &line[leading_spaces(line)?..];
    let (delim, tail) = if let Some(tail) = rest.strip_prefix("```") {
        ("```", tail)
    } else {
        ("~~~", rest.strip_prefix("~~~")?)
    };
    tail.bytes().all(|b| b == b' ').then_some(delim)
}

fn fence_delimiter(line: &str) -> Option<&'static str> {
    let rest = &line[leading_spaces(line)?..];
    let (delim, tail) = if let Some(tail) = rest.strip_prefix("```") {
        ("```", tail)
    } else {
        ("~~~", rest.strip_prefix("~~~")?)
    };
    let info = tail
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        .count();
    if info > 32 {
        return None;
    }
    tail[info..].bytes().all(|b| b == b' ').then_some(delim)
}

fn process_line(
    line: &str,
    markers: &mut Vec<Marker>,
    mixed: &mut bool,
    has_occlusion: &mut bool,
) -> (String, bool) {
    let mut rest = String::new();
    let mut end = 0usize;
    let mut pos = 0usize;
    let mut invalid = false;
    while pos < line.len() {
        if let Some(match_end) = try_span(line, pos) {
            rest.push_str(&line[end..pos]);
            rest.push('x');
            let text = &line[pos..match_end];
            if text.starts_with('!') {
                match parse_complex_marker(text) {
                    None => invalid = true,
                    Some(marker) => {
                        if marker.has_occlusion() {
                            *has_occlusion = true;
                        }
                        markers.push(marker);
                    }
                }
            } else if occlusion_word(text) {
                invalid = true;
            } else if let Some(inner) = text.strip_prefix('\\') {
                match parse_complex_marker(inner) {
                    None => invalid = true,
                    Some(marker) => {
                        if marker.has_occlusion() {
                            invalid = true;
                        }
                    }
                }
            } else {
                *mixed = true;
            }
            end = match_end;
            pos = match_end;
        } else {
            pos += line[pos..].chars().next().map_or(1, char::len_utf8);
        }
    }
    rest.push_str(&line[end..]);
    (rest, invalid)
}

struct Section {
    markers: Vec<Marker>,
    has_occlusion: bool,
}

fn parse_section(raw: &str) -> Option<Section> {
    if raw_forbidden(raw) {
        return None;
    }
    let mut delimiter: Option<&str> = None;
    let mut mixed = false;
    let mut has_occlusion = false;
    let mut markers: Vec<Marker> = Vec::new();
    for line in split_lines(raw) {
        if let Some(delim) = delimiter {
            if occlusion_word(line) {
                return None;
            }
            if closing_delimiter(line) == Some(delim) {
                delimiter = None;
            } else if line.contains("```") || line.contains("~~~") {
                return None;
            }
            continue;
        }
        if let Some(open) = fence_delimiter(line) {
            if occlusion_word(line) {
                return None;
            }
            delimiter = Some(open);
            mixed = true;
            continue;
        }
        if line.contains("``") || line.contains("~~~") {
            return None;
        }
        let (rest, invalid) = process_line(line, &mut markers, &mut mixed, &mut has_occlusion);
        if invalid || markers.len() > MAX_CARD_IMAGES || complex_test(&rest) {
            return None;
        }
    }
    if delimiter.is_some() || (mixed && markers.is_empty()) {
        return None;
    }
    Some(Section {
        markers,
        has_occlusion,
    })
}

/// 提取卡片正反两区经严格核验的图片标记；任一区非法返回 None。
pub(crate) fn complex_image_markers(card: &Value) -> Option<(Vec<Marker>, Vec<Marker>)> {
    let text_of = |key: &str| match card.get(key) {
        None | Some(Value::Null) => Some(""),
        Some(Value::String(text)) => Some(text.as_str()),
        Some(_) => None,
    };
    let content = parse_section(text_of("content")?)?;
    let answer = parse_section(text_of("answer")?)?;
    if content.markers.len() + answer.markers.len() > MAX_CARD_IMAGES {
        return None;
    }
    let card_has_occlusion = content.has_occlusion || answer.has_occlusion;
    let source = card.get("sourceId").filter(|value| !value.is_null());
    let anchor = card.get("anchor").filter(|value| !value.is_null());
    if !card_has_occlusion {
        if source.is_some() || anchor.is_some() {
            return None;
        }
    } else {
        if source.is_some_and(|value| value.as_str().is_none_or(|s| js_trim(s).is_empty())) {
            return None;
        }
        if anchor.is_some_and(|value| !valid_anchor(value)) {
            return None;
        }
    }
    Some((content.markers, answer.markers))
}
