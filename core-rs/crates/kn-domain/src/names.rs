//! 同一作用域内的名称顺延。调用方只提供排除自身后的已占用名称。
use std::collections::HashSet;

const MAX_SAFE_INDEX: u64 = 9_007_199_254_740_991;

fn prefix(text: &str, mut units: usize) -> &str {
    for (offset, ch) in text.char_indices() {
        if ch.len_utf16() > units {
            return &text[..offset];
        }
        units -= ch.len_utf16();
    }
    text
}

pub fn next_unique_name(desired: &str, existing: &[String]) -> String {
    // 无上限时编号总能放下。
    unique_name(desired, existing, usize::MAX).unwrap_or_else(|| desired.trim().to_owned())
}

/// 长度按 UTF-16 码元计算。无法容纳完整编号时返回 None。
pub fn unique_name(desired: &str, existing: &[String], max_length: usize) -> Option<String> {
    let used: HashSet<&str> = existing.iter().map(String::as_str).collect();
    allocate(desired, max_length, prefix, used.len(), |name| {
        used.contains(name)
    })
}

/// 题面和答案共用命名空间。先占用未改名点的名称，余下按本次提交顺序分配。
pub fn reading_point_names(
    before: &[(String, String)],
    points: &[(String, String)],
) -> Vec<String> {
    let prior: std::collections::HashMap<_, _> =
        before.iter().map(|(id, name)| (id, name.trim())).collect();
    let unchanged = |id: &String, name: &str| prior.get(id).copied() == Some(name.trim());
    let mut used: HashSet<String> = points
        .iter()
        .filter(|(id, name)| unchanged(id, name))
        .map(|(_, name)| name.trim().to_owned())
        .collect();
    points
        .iter()
        .map(|(id, name)| {
            if unchanged(id, name) {
                return name.clone();
            }
            let resolved = allocate(name, 120, prefix, used.len(), |candidate| {
                used.contains(candidate)
            })
            .unwrap_or_else(|| name.trim().to_owned());
            used.insert(resolved.clone());
            resolved
        })
        .collect()
}

/// 资料库显示名同时避开目录与已登记别名，按小写比较但保留用户输入的大小写。
pub fn library_label(desired: &str, existing: &[String]) -> String {
    library_name(desired, existing, 80, prefix)
}

/// 桌面建库目录按 Unicode 标量计数，与库名校验一致。
pub fn library_directory(desired: &str, existing: &[String]) -> String {
    library_name(desired, existing, 64, |text, limit| {
        text.char_indices()
            .nth(limit)
            .map_or(text, |(end, _)| &text[..end])
    })
}

fn library_name(
    desired: &str,
    existing: &[String],
    limit: usize,
    truncate: fn(&str, usize) -> &str,
) -> String {
    let used: HashSet<String> = existing.iter().map(|name| name.to_lowercase()).collect();
    allocate(desired, limit, truncate, used.len(), |name| {
        used.contains(&name.to_lowercase())
    })
    .unwrap_or_else(|| desired.trim().to_owned())
}

fn allocate(
    desired: &str,
    max_length: usize,
    truncate: fn(&str, usize) -> &str,
    occupied: usize,
    taken: impl Fn(&str) -> bool,
) -> Option<String> {
    if max_length == 0 {
        return None;
    }
    let name = truncate(desired.trim(), max_length).trim_end();
    if !taken(name) {
        return Some(name.to_owned());
    }
    let (base, start) = match name.strip_suffix(')').and_then(|s| s.rsplit_once('(')) {
        Some((base, digits))
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) =>
        {
            let next = digits
                .parse::<u64>()
                .ok()
                .and_then(|n| n.checked_add(1))
                .filter(|n| (2..=MAX_SAFE_INDEX).contains(n))
                .unwrap_or(2);
            (base, next)
        }
        _ => (name, 2),
    };
    // 每次产生不同后缀，最多尝试已占用数加一次。
    for offset in 0..=occupied {
        let index = start.checked_add(offset as u64)?;
        let suffix = format!("({index})");
        let stem = truncate(base, max_length.checked_sub(suffix.len())?);
        let candidate = format!("{stem}{suffix}");
        if !taken(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_case_is_preserved_and_folder_case_is_distinct() {
        let used = ["abc(2)".into(), "AbC(3)".into(), "ABC(5)".into()];
        assert_eq!(library_label(" ABC(2) ", &used), "ABC(4)");
        assert_eq!(next_unique_name(" ABC(2) ", &used), "ABC(2)");
        assert_eq!(library_label("İ", &["i\u{307}".into()]), "İ(2)");
    }

    #[test]
    fn library_limits_preserve_the_complete_suffix() {
        let name = "𠮷".repeat(64);
        assert_eq!(
            library_directory(&name, std::slice::from_ref(&name)),
            format!("{}(2)", "𠮷".repeat(61))
        );
        let label = "𠮷".repeat(40);
        assert_eq!(
            library_label(&label, std::slice::from_ref(&label)),
            format!("{}(2)", "𠮷".repeat(38))
        );
        assert_eq!(
            library_directory("a(9)", &["A(9)".into(), "a(10)".into()]),
            "a(11)"
        );
    }

    #[test]
    fn point_names_reserve_unchanged_names_first() {
        let point = |id: &str, name: &str| (id.to_owned(), name.to_owned());
        let before = [point("a", "旧"), point("b", "同名"), point("c", "同名(3)")];
        let next = [
            point("a", "同名"),
            point("d", "同名"),
            before[1].clone(),
            before[2].clone(),
        ];
        assert_eq!(
            reading_point_names(&before, &next),
            ["同名(2)", "同名(4)", "同名", "同名(3)"]
        );
        assert_eq!(
            reading_point_names(&before, &[point("a", "同名")]),
            ["同名"]
        );
    }

    #[test]
    fn bounded_suffixes() {
        let name = format!("{}𠮷ab", "字".repeat(76));
        let numbered = format!("{}(2)", "字".repeat(76));
        let used = vec![name.clone(), numbered];
        assert_eq!(
            unique_name(&name, &used, 80),
            Some(format!("{}(3)", "字".repeat(76)))
        );
        assert_eq!(unique_name("ab", &["ab".into()], 2), None);
        assert_eq!(
            unique_name("a(9)", &["a(9)".into()], 4).as_deref(),
            Some("(10)")
        );
        assert_eq!(unique_name("a", &[], 0), None);
    }
}
