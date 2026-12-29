//! 同卡批量查询，写回仅修改锚点列，不更改关系。
use crate::{
    connection::map_sql_err,
    mobile_document::{invalid, Document},
    mobile_points::{Change, Range},
};
use kn_kernel::KnResult;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const LINKS:&str="WITH links(side,target,mark) AS (
 SELECT 0,id,anchor FROM nodes WHERE source_id=?1 AND anchor IS NOT NULL
 UNION ALL SELECT 0,id,anchor FROM nodes WHERE parent_id=?1 AND source_id IS NULL AND anchor IS NOT NULL
 UNION ALL SELECT 1,child_id,anchor FROM card_relations WHERE parent_id=?1 AND source_id=?1 AND kind='related'
 UNION ALL SELECT 2,parent_id,anchor FROM card_relations WHERE child_id=?1 AND source_id=?1 AND kind='related'
 UNION ALL SELECT 3,dependent_id,prerequisite_anchor FROM card_dependency_overrides WHERE prerequisite_id=?1 AND mode='require'
 UNION ALL SELECT 4,prerequisite_id,dependent_anchor FROM card_dependency_overrides WHERE dependent_id=?1 AND mode='require')
 SELECT side,n.id,n.title,n.kind,mark FROM links JOIN nodes n ON n.id=target
 WHERE mark IS NOT NULL AND n.deleted_at IS NULL AND n.kind<>'folder'";
struct Link {
    side: i32,
    id: String,
    title: String,
    kind: String,
    mark: Value,
}
fn links(db: &Connection, id: &str) -> KnResult<Vec<Link>> {
    let mut stmt = db.prepare_cached(LINKS).map_err(map_sql_err)?;
    let mut rows = stmt.query([id]).map_err(map_sql_err)?;
    let mut result = vec![];
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let raw: String = row.get(4).map_err(map_sql_err)?;
        let mark: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
        if mark.is_null() {
            continue;
        }
        result.push(Link {
            side: row.get(0).map_err(map_sql_err)?,
            id: row.get(1).map_err(map_sql_err)?,
            title: row.get(2).map_err(map_sql_err)?,
            kind: row.get(3).map_err(map_sql_err)?,
            mark,
        });
    }
    Ok(result)
}
fn base36(mut n: usize) -> String {
    let mut v = vec![];
    loop {
        v.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[n % 36] as char);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    v.into_iter().rev().collect()
}
pub(super) fn stamp(text: &[u16]) -> String {
    let h = text.iter().fold(0x811c9dc5u32, |h, u| {
        (h ^ u32::from(*u)).wrapping_mul(0x01000193)
    });
    format!("{}:{}", base36(text.len()), base36(h as usize))
}
fn slice(text: &[u16], r: &Range) -> KnResult<String> {
    String::from_utf16(text.get(r.start..r.end).ok_or_else(invalid)?).map_err(|_| invalid())
}
fn ranges(m: &Value, text: &[u16]) -> KnResult<Vec<Range>> {
    let quote = m["quote"].as_str().ok_or_else(invalid)?;
    let start = m["start"].as_u64().unwrap_or(0) as usize;
    let mut rs: Vec<Range> = if let Some(v) = m["ranges"].as_array().filter(|v| !v.is_empty()) {
        serde_json::from_value(json!(v)).map_err(|_| invalid())?
    } else {
        vec![Range {
            start,
            end: start
                .checked_add(quote.encode_utf16().count())
                .ok_or_else(invalid)?,
        }]
    };
    if rs.iter().any(|r| r.start >= r.end) {
        return Err(invalid());
    }
    if rs
        .iter()
        .map(|r| slice(text, r))
        .collect::<KnResult<String>>()
        .is_ok_and(|v| v == quote)
    {
        return Ok(rs);
    }
    let needle: Vec<_> = quote.encode_utf16().collect();
    if needle.is_empty() {
        return Err(invalid());
    }
    let mut hits = text
        .windows(needle.len())
        .enumerate()
        .filter(|(_, s)| *s == needle);
    let (pos, _) = hits.next().ok_or_else(invalid)?;
    if hits.next().is_some() {
        return Err(invalid());
    }
    rs = vec![Range {
        start: pos,
        end: pos + needle.len(),
    }];
    Ok(rs)
}
pub(super) fn project(db: &Connection, id: &str, doc: &Document) -> KnResult<Value> {
    let mut result = vec![];
    let mut units: [Option<Vec<u16>>; 2] = [None, None];
    for link in links(db, id)? {
        let i = usize::from(link.mark["section"] == "answer");
        let field = &doc[i];
        let text = units[i].get_or_insert_with(|| field.raw.encode_utf16().collect());
        let (relation, kind) = match link.side {
            0 => (
                "memory",
                if link.kind == "material" {
                    "extract"
                } else {
                    link.kind.as_str()
                },
            ),
            1 | 2 => ("related", "related"),
            _ => ("prerequisite", "prerequisite"),
        };
        let Ok(rs) = ranges(&link.mark, text) else {
            continue;
        };
        for r in rs {
            let quote = slice(text, &r)?;
            result.push(json!({"section":if i==0{"question"}else{"answer"},"start":field.project(r.start),"end":field.project(r.end),"quote":quote,"kind":kind,"relation":relation,"targetId":link.id,"targetTitle":link.title,"targetKind":link.kind}));
        }
    }
    Ok(Value::Array(result))
}
pub(super) fn rebase(db: &Connection, id: &str, old: &Document, next: &Document) -> KnResult<()> {
    let mut changes: [Option<(Change, String)>; 2] = [None, None];
    for mut link in links(db, id)? {
        let i = usize::from(link.mark["section"] == "answer");
        if old[i].raw == next[i].raw {
            continue;
        }
        let (change, hash) = changes[i].get_or_insert_with(|| {
            let c = Change::new(&old[i].raw, &next[i].raw);
            let hash = stamp(&c.b);
            (c, hash)
        });
        let rs = change.apply(&ranges(&link.mark, &change.a)?, false)?;
        let encoded = if let (Some(first), Some(last)) = (rs.first(), rs.last()) {
            let m = &mut link.mark;
            m["quote"] = json!(rs
                .iter()
                .map(|r| slice(&change.b, r))
                .collect::<KnResult<String>>()?);
            m["prefix"] = json!(String::from_utf16_lossy(
                &change.b[first.start.saturating_sub(40)..first.start]
            ));
            m["suffix"] = json!(String::from_utf16_lossy(
                &change.b[last.end..change.b.len().min(last.end + 40)]
            ));
            m["stamp"] = json!(hash);
            m["start"] = json!(first.start);
            m["ranges"] = json!(rs);
            Some(m.to_string())
        } else {
            None
        };
        let sql=match link.side{
 0=>"UPDATE nodes SET anchor=?1 WHERE id=?2 AND (source_id=?3 OR (parent_id=?3 AND source_id IS NULL))",
 1=>"UPDATE card_relations SET anchor=?1 WHERE child_id=?2 AND parent_id=?3 AND kind='related'",
 2=>"UPDATE card_relations SET anchor=?1 WHERE parent_id=?2 AND child_id=?3 AND kind='related'",
 3=>"UPDATE card_dependency_overrides SET prerequisite_anchor=?1 WHERE dependent_id=?2 AND prerequisite_id=?3",
 _=>"UPDATE card_dependency_overrides SET dependent_anchor=?1 WHERE prerequisite_id=?2 AND dependent_id=?3"
 };
        if db
            .execute(sql, params![encoded, link.id, id])
            .map_err(map_sql_err)?
            != 1
        {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::call;
    #[test]
    fn marks_move_without_changing_links() -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut lib = crate::connection::LibraryConn::open(&path, true)?;
        let db = &mut lib.conn;
        for (id, kind) in [
            ("src", "topic"),
            ("a", "topic"),
            ("b", "material"),
            ("c", "cloze"),
        ] {
            call(
                db,
                "mobileCardSave",
                json!({"id":id,"kind":kind,"title":id,"parentId":"folder:unfiled","folderId":"folder:unfiled","updatedAt":1700000000123_i64}),
            )?;
        }
        let save = |db: &mut Connection, text: &str| {
            call(db, "mobileCardSave", json!({"id":"src","content":text}))
        };
        save(db, "😀短语\n第二段")?;
        let m = json!({"quote":"短语","start":2,"ranges":[{"start":2,"end":4}]}).to_string();
        db.execute(
            "UPDATE nodes SET source_id='src',anchor=?1 WHERE id IN ('a','b','c')",
            [&m],
        )?;
        db.execute("INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor) VALUES('a','src','related','src',?1)",[&m])?;
        db.execute("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,prerequisite_anchor) VALUES('src','c','require',?1)",[&m])?;
        let get = |db: &Connection| crate::mobile::detail(db, "src");
        let p = call(
            db,
            "mobileReadingPoint",
            json!({"op":"add","cardId":"src","quote":"短语"}),
        )?;
        for k in ["topic", "extract", "cloze", "related", "prerequisite"] {
            assert!(p["anchorHighlights"]
                .as_array()
                .ok_or("marks")?
                .iter()
                .any(|v| v["kind"] == k));
        }
        let history = || "SELECT value FROM settings WHERE key='syncPointHistoryV1:src'";
        let previous: String = db.query_row(history(), [], |r| r.get(0))?;
        assert!(call(
            db,
            "mobileCardSave",
            json!({"id":"src","content":"新😀短语\n第二段","priority":11})
        )
        .is_err());
        assert_eq!(get(db)?, p);
        assert_eq!(
            previous,
            db.query_row(history(), [], |r| r.get::<_, String>(0))?
        );
        save(db, "新😀短语\n第二段")?;
        assert_eq!(get(db)?["readingPoints"][0]["ranges"][0]["start"], 3);
        save(db, "新😀短插语\n第二段")?;
        let split = get(db)?;
        assert_eq!(
            split["anchorHighlights"].as_array().ok_or("marks")?.len(),
            10
        );
        assert_eq!(
            split["readingPoints"][0]["ranges"],
            json!([{"start":3,"end":4},{"start":5,"end":6}])
        );
        assert_eq!(
            split["readingPoints"][0]["name"],
            p["readingPoints"][0]["name"]
        );
        save(db, "第二段")?;
        let deleted = get(db)?;
        assert_eq!(deleted["anchorHighlights"], json!([]));
        assert_eq!(deleted["readingPoints"], json!([]));
        for sql in ["SELECT COUNT(*)=3 FROM nodes WHERE source_id='src' AND anchor IS NULL",
 "SELECT COUNT(*)=1 FROM card_relations WHERE source_id='src' AND anchor IS NULL",
 "SELECT COUNT(*)=1 FROM card_dependency_overrides WHERE prerequisite_id='src' AND prerequisite_anchor IS NULL"]{
 assert!(db.query_row(sql,[],|r|r.get::<_,bool>(0))?);
 }
        drop(lib);
        std::fs::remove_dir_all(path)?;
        Ok(())
    }
}
