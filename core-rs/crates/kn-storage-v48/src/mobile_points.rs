//! 阅读点存储使用原文 UTF-16 坐标，仅在跨桥时展开。
use crate::{
    card_ops::card_get,
    connection::map_sql_err,
    mobile_document::{invalid, read, Document},
};
use kn_kernel::KnResult;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
mod history;
mod mapping;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Range {
    pub start: usize,
    pub end: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Point {
    id: String,
    name: String,
    #[serde(default = "question")]
    section: String,
    ranges: Vec<Range>,
}
fn question() -> String {
    "question".into()
}
fn field(section: &str) -> KnResult<usize> {
    match section {
        "question" => Ok(0),
        "answer" => Ok(1),
        _ => Err(invalid()),
    }
}
fn size(s: &str) -> usize {
    s.encode_utf16().count()
}
fn setting(db: &Connection, key: &str) -> KnResult<Value> {
    let value: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    serde_json::from_str(value.as_deref().unwrap_or("null")).map_err(|_| invalid())
}
fn put(db: &Connection, key: &str, value: &str) -> KnResult<()> {
    db.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[key,value]).map_err(map_sql_err)?;
    Ok(())
}
fn load(db: &Connection, id: &str) -> KnResult<(Value, Vec<Point>)> {
    let raw = setting(db, &format!("cardReadingPoints:{id}"))?;
    let list = if raw.is_object() {
        &raw["points"]
    } else {
        &raw
    };
    let points = if raw.is_null() {
        vec![]
    } else {
        serde_json::from_value(list.clone()).map_err(|_| invalid())?
    };
    Ok((raw, points))
}
fn validate(points: &[Point], doc: &Document) -> KnResult<()> {
    if points.is_empty() {
        return Ok(());
    }
    let lens = [size(&doc[0].raw), size(&doc[1].raw)];
    let mut ids = HashSet::new();
    if points.len() > 200 {
        return Err(invalid());
    }
    for p in points {
        let len = lens[field(&p.section)?];
        if !ids.insert(&p.id)
            || p.id.trim() != p.id
            || !(1..=128).contains(&size(&p.id))
            || p.name.trim().is_empty()
            || size(&p.name) > 120
            || !(1..=32).contains(&p.ranges.len())
            || p.ranges.iter().any(|r| r.start >= r.end || r.end > len)
        {
            return Err(invalid());
        }
    }
    Ok(())
}
pub(super) fn project(db: &Connection, id: &str, doc: &Document) -> KnResult<Value> {
    let (_, mut points) = load(db, id)?;
    validate(&points, doc)?;
    for p in &mut points {
        let f = &doc[field(&p.section)?];
        for r in &mut p.ranges {
            r.start = f.project(r.start);
            r.end = f.project(r.end);
        }
    }
    Ok(json!(points))
}
fn persist(
    db: &Connection,
    id: &str,
    mut raw: Value,
    old: (&Document, &[Point]),
    next: (&Document, &[Point]),
) -> KnResult<()> {
    validate(old.1, old.0)?;
    validate(next.1, next.0)?;
    history::record(db, id, old, next)?;
    if old.1 == next.1 {
        return Ok(());
    }
    if raw.is_object() {
        raw["points"] = json!(next.1)
    } else {
        raw = json!(next.1)
    }
    let text = raw.to_string();
    if size(&text) > 65536 {
        return Err(invalid());
    }
    put(db, &format!("cardReadingPoints:{id}"), &text)
}
fn rename(base: &str, points: &[Point]) -> KnResult<String> {
    if size(base) > 120 {
        return Err(invalid());
    }
    let existing: Vec<String> = points.iter().map(|p| p.name.clone()).collect();
    kn_domain::names::unique_name(base, &existing, 120).ok_or_else(invalid)
}
fn create(doc: &Document, args: &Value, points: &[Point]) -> KnResult<Point> {
    let section = args["section"].as_str().unwrap_or("question");
    let f = &doc[field(section)?];
    let quote = args["quote"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(invalid)?;
    let n = args["occurrence"].as_u64().unwrap_or(0) as usize;
    let (at, _) = f.raw.match_indices(quote).nth(n).ok_or_else(invalid)?;
    let start = size(&f.raw[..at]);
    let end = start + size(quote);
    let units: Vec<_> = f.raw.encode_utf16().collect();
    let line = units[..start]
        .iter()
        .rposition(|&u| u == 10)
        .map_or(0, |i| i + 1);
    let stop = units[start..]
        .iter()
        .position(|&u| u == 10)
        .map_or(units.len(), |i| i + start);
    let text = String::from_utf16(&units[line..stop])
        .map_err(|_| invalid())?
        .replace(['\u{fffc}', '*', '_', '~', '\x60', '='], "");
    let mut title = text
        .trim_start_matches([' ', '#', '>', '-', '+', '\t'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if let Some((number, rest)) = title.split_once(". ") {
        if number.parse::<usize>().is_ok() {
            title = rest.into();
        }
    }
    let mut len = 0;
    title = title
        .trim_start_matches("[x] ")
        .trim_start_matches("[ ] ")
        .chars()
        .take_while(|c| {
            len += c.len_utf16();
            len <= 40
        })
        .collect();
    let name = args["name"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(if title.is_empty() {
            "阅读点"
        } else {
            &title
        });
    Ok(Point {
        id: format!("rp-{}", uuid::Uuid::now_v7()),
        name: rename(name, points)?,
        section: section.into(),
        ranges: vec![Range { start, end }],
    })
}
pub(super) fn change(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let id = args["cardId"].as_str().ok_or_else(invalid)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let card = card_get(&tx, id)?
        .filter(|c| c.kind != "folder" && c.deleted_at.is_none())
        .ok_or_else(invalid)?;
    let doc = read(&card)?;
    let (raw, old) = load(&tx, id)?;
    let mut next = old.clone();
    match args["op"].as_str() {
        Some("add") => next.push(create(&doc, args, &old)?),
        Some("remove") => {
            let key = args["pointId"].as_str().ok_or_else(invalid)?;
            next.retain(|p| p.id != key);
        }
        _ => return Err(invalid()),
    }
    persist(&tx, id, raw, (&doc, &old), (&doc, &next))?;
    let result = crate::mobile::detail(&tx, id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(result)
}

pub(super) struct Change {
    pub a: Vec<u16>,
    pub b: Vec<u16>,
    start: usize,
    stop: usize,
    after: usize,
    matches: Option<Vec<(usize, usize, usize)>>,
}
impl Change {
    pub fn new(old: &str, new: &str) -> Self {
        let start: usize = old
            .chars()
            .zip(new.chars())
            .take_while(|(a, b)| a == b)
            .map(|(a, _)| a.len_utf16())
            .sum();
        let a: Vec<_> = old.encode_utf16().collect();
        let b: Vec<_> = new.encode_utf16().collect();
        let tail = old
            .chars()
            .rev()
            .zip(new.chars().rev())
            .take_while(|(a, b)| a == b)
            .map(|(a, _)| a.len_utf16())
            .sum::<usize>()
            .min(a.len().min(b.len()) - start);
        let stop = a.len() - tail;
        let after = b.len() - tail;
        let matches = mapping::pairs(&a[start..stop], &b[start..after], start);
        Self {
            matches,
            a,
            b,
            start,
            stop,
            after,
        }
    }
    pub fn apply(&self, ranges: &[Range], point: bool) -> KnResult<Vec<Range>> {
        let (start, stop, after) = (self.start, self.stop, self.after);
        let (a, b) = (&self.a, &self.b);
        let mut next = vec![];
        for r in ranges {
            if r.end <= start {
                next.push(r.clone());
                continue;
            }
            if r.start >= stop {
                next.push(Range {
                    start: r.start - stop + after,
                    end: r.end - stop + after,
                });
                continue;
            }
            if r.start < start {
                next.push(Range {
                    start: r.start,
                    end: start,
                });
            }
            if let Some(pairs) = &self.matches {
                mapping::append(&mut next, pairs, r);
            } else if start < stop && start < after {
                // 超过矩阵上限时只接受可唯一定位的原文。
                let left = r.start.max(start);
                let right = r.end.min(stop);
                let needle = &a[left..right];
                let mut hits = b[start..after]
                    .windows(needle.len())
                    .enumerate()
                    .filter(|(_, v)| *v == needle);
                let (i, _) = hits.next().ok_or_else(invalid)?;
                if hits.next().is_some() {
                    return Err(invalid());
                }
                next.push(Range {
                    start: start + i,
                    end: start + i + needle.len(),
                });
            }
            if r.end > stop {
                next.push(Range {
                    start: after,
                    end: r.end - stop + after,
                });
            }
        }
        if next.is_empty()
            && point
            && after > start
            && !a[start..stop].contains(&10)
            && ((start > 0 && a[start - 1] != 10) || (stop < a.len() && a[stop] != 10))
        {
            next.push(Range { start, end: after });
        }

        let mut merged: Vec<Range> = vec![];
        for r in next {
            if let Some(last) = merged.last_mut().filter(|v| v.end == r.start) {
                last.end = r.end;
            } else {
                merged.push(r);
            }
        }
        Ok(merged)
    }
}
fn remap(points: &mut [Point], section: &str, old: &str, new: &str) -> KnResult<()> {
    if old == new {
        return Ok(());
    }
    let change = Change::new(old, new);
    for p in points.iter_mut().filter(|p| p.section == section) {
        p.ranges = change.apply(&p.ranges, true)?;
    }
    Ok(())
}
pub(super) fn rebase(db: &Connection, id: &str, old: &Document, next: &Document) -> KnResult<()> {
    let (raw, points) = load(db, id)?;
    validate(&points, old)?;
    let mut updated = points.clone();
    if !points.is_empty() {
        remap(&mut updated, "question", &old[0].raw, &next[0].raw)?;
        remap(&mut updated, "answer", &old[1].raw, &next[1].raw)?;
        updated.retain(|p| !p.ranges.is_empty());
    }
    persist(db, id, raw, (old, &points), (next, &updated))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn asset_name_is_not_a_quote() -> KnResult<()> {
        let doc = [
            crate::mobile_document::Field::new(
                "\u{fffc}asset",
                &json!([{"at":0,"embed":{"assetId":"a".repeat(64),"name":"asset","boxes":[]}}])
                    .to_string(),
            )?,
            crate::mobile_document::Field::new("", "[]")?,
        ];
        let p = create(&doc, &json!({"quote":"asset"}), &[])?;
        assert_eq!(p.ranges, vec![Range { start: 1, end: 6 }]);
        assert!(create(&doc, &json!({"quote":"asset","occurrence":1}), &[]).is_err());
        Ok(())
    }
    fn point(name: &str) -> Point {
        Point {
            id: "rp-1".into(),
            name: name.into(),
            section: "question".into(),
            ranges: vec![Range { start: 0, end: 1 }],
        }
    }
    #[test]
    fn rename_uses_shared_unique_name_with_utf16_limit() -> KnResult<()> {
        // 未重名保留；重名从 (2) 起并在已有数字后缀后续号。
        assert_eq!(rename("数学", &[])?, "数学");
        assert_eq!(rename("数学", &[point("数学")])?, "数学(2)");
        assert_eq!(
            rename("数学", &[point("数学"), point("数学(2)")])?,
            "数学(3)"
        );
        assert_eq!(
            rename("数学(2)", &[point("数学(2)"), point("数学(3)")])?,
            "数学(4)"
        );
        // 中日韩与代理对按 UTF-16 码元计数，编号只能落在 120 单位内。
        let emoji = "\u{1f4da}"; // 2 UTF-16 单位
        let base = format!("{}{}", "书", emoji.repeat(58)); // 1 + 116 = 117
        let occupied = [point(&base)];
        let next = rename(&base, &occupied)?;
        assert_eq!(size(&next), 120);
        assert!(next.ends_with("(2)"));
        assert_ne!(next, base);
        // 超长用户输入被拒绝，而非截断。
        assert!(rename(&"书".repeat(121), &[]).is_err());
        assert!(rename(&format!("{}{}", "书".repeat(119), "ab"), &[]).is_err());
        Ok(())
    }
    #[test]
    fn rename_handles_numeric_suffix_overflow_bounds() -> KnResult<()> {
        // 安全上限 MAX_SAFE_INDEX(9007199254740991) 与 u64::MAX 后缀均不得死循环。
        let safe = "A(9007199254740991)";
        assert_eq!(rename(safe, &[point(safe)])?, "A(2)");
        let overflow = format!("A({})", u64::MAX);
        assert_eq!(rename(&overflow, &[point(&overflow)])?, "A(2)");
        // 已占用所有短编号时，仍在有限步内给出未占用的合法结果。
        let mut taken: Vec<Point> = (2..=20).map(|i| point(&format!("A({i})"))).collect();
        taken.push(point("A"));
        assert_eq!(rename("A", &taken)?, "A(21)");
        Ok(())
    }
}
