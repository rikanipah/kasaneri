//! 搜索前缀（@Z/@J/@T/@B）解析、系统标签归一化与 LIKE 转义（跨端唯一实现）。
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSearchQuery {
    pub kinds: Option<Vec<String>>,
    pub tag: Option<String>,
    pub text: String,
}

pub fn tag_from_label(raw: &str) -> String {
    match raw.to_lowercase().as_str() {
        "留存判断" | "留存判定" | "on hold" => "hold".to_string(),
        "已搁置" | "buried" => "buried".to_string(),
        "难点" | "leech" => "leech".to_string(),
        "稍后" | "later" => "later".to_string(),
        _ => raw.to_string(),
    }
}

fn strip_leading_on_hold(s: &str) -> String {
    let lower = s.to_lowercase();
    if let Some(after_on) = lower.strip_prefix("on") {
        let ws_len = after_on
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum::<usize>();
        if ws_len > 0 {
            let after_ws = &after_on[ws_len..];
            if let Some(after_hold) = after_ws.strip_prefix("hold") {
                if after_hold.is_empty()
                    || after_hold
                        .chars()
                        .next()
                        .map(char::is_whitespace)
                        .unwrap_or(false)
                {
                    let consumed = 2 + ws_len + 4;
                    return format!("hold{}", &s[consumed..]);
                }
            }
        }
    }
    s.to_string()
}

/// 解析 `@Z`/`@J`/`@T`/`@B` 开头前缀（对齐桌面 `src/core/search-filter.ts` 与安卓 `ScaleSearchCompiler`）。
pub fn parse_card_search(query: &str) -> CardSearchQuery {
    let mut text = query.trim().to_string();
    let mut kinds: Vec<String> = Vec::new();
    let mut tag: Option<String> = None;

    loop {
        let mut chars = text.chars();
        if chars.next() != Some('@') {
            break;
        }
        let Some(letter_ch) = chars.next() else {
            break;
        };
        let letter = letter_ch.to_ascii_lowercase();
        if !matches!(letter, 'z' | 'j' | 'b' | 't') {
            break;
        }
        if let Some(after) = chars.next() {
            if after.is_ascii_alphanumeric() {
                break;
            }
        }
        let rest_start = '@'.len_utf8() + letter_ch.len_utf8();
        text = text[rest_start..].trim().to_string();
        if letter == 'b' {
            let normalized = strip_leading_on_hold(&text);
            let mut parts = normalized.split_whitespace();
            let first = parts.next().unwrap_or("");
            tag = Some(tag_from_label(first));
            text = parts.collect::<Vec<_>>().join(" ");
            continue;
        }
        let kind = match letter {
            'z' => "topic",
            'j' => "cloze",
            _ => "material",
        };
        if !kinds.iter().any(|k| k == kind) {
            kinds.push(kind.to_string());
        }
    }

    CardSearchQuery {
        kinds: if kinds.is_empty() { None } else { Some(kinds) },
        tag,
        text,
    }
}

pub fn escape_like_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_prefix_and_escapes_like() {
        let p = parse_card_search("@J @B on hold 质量分数");
        assert_eq!(p.kinds, Some(vec!["cloze".to_string()]));
        assert_eq!(p.tag.as_deref(), Some("hold"));
        assert_eq!(p.text, "质量分数");
        assert_eq!(escape_like_text("a%b_c\\d"), "a\\%b\\_c\\\\d");
    }
}
