//! 挂载端内容应用执行：锚点定位与重映射（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 锚点重映射（对齐桌面 remapChildAnchors / remapAnchor） ----------

/// 桌面 `documentStamp`：UTF-16 码元上的 FNV-1a，与 `mobile_anchors::stamp` 一致。
pub(crate) fn document_stamp(text: &str) -> String {
    crate::mobile_anchors::stamp(&text.encode_utf16().collect::<Vec<u16>>())
}

/// 桌面 `locateAnchor`：唯一命中优先，其次按 prefix/suffix 上下文，最后退回 anchor.start。
pub(crate) fn locate_anchor(text: &str, anchor: &Value) -> Option<usize> {
    let quote = anchor.get("quote").and_then(Value::as_str).unwrap_or("");
    if quote.is_empty() {
        return None;
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let needle: Vec<u16> = quote.encode_utf16().collect();
    let mut hits = Vec::new();
    for at in 0..=units.len().saturating_sub(needle.len()) {
        if units[at..at + needle.len()] == needle[..] {
            hits.push(at);
        }
    }
    if hits.len() == 1 {
        return Some(hits[0]);
    }
    let prefix = anchor.get("prefix").and_then(Value::as_str).unwrap_or("");
    let suffix = anchor.get("suffix").and_then(Value::as_str).unwrap_or("");
    let prefix_units: Vec<u16> = prefix.encode_utf16().collect();
    let suffix_units: Vec<u16> = suffix.encode_utf16().collect();
    let contextual: Vec<usize> = hits
        .into_iter()
        .filter(|&at| {
            let before_ok = prefix_units.is_empty()
                || at >= prefix_units.len()
                    && units[at - prefix_units.len()..at] == prefix_units[..];
            let end = at + needle.len();
            let after_ok = suffix_units.is_empty()
                || end + suffix_units.len() <= units.len()
                    && units[end..end + suffix_units.len()] == suffix_units[..];
            before_ok && after_ok
        })
        .collect();
    if contextual.len() == 1 {
        return Some(contextual[0]);
    }
    let start = anchor
        .get("start")
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    start.filter(|pos| contextual.contains(pos))
}

/// 桌面 `anchorRanges`：ranges 非空时取 ranges，否则由 start + quote 长度构造。
pub(crate) fn anchor_ranges(anchor: &Value) -> Vec<crate::mobile_points::Range> {
    let quote = anchor.get("quote").and_then(Value::as_str).unwrap_or("");
    let start = anchor.get("start").and_then(Value::as_u64).unwrap_or(0) as usize;
    let raw: Vec<crate::mobile_points::Range> = match anchor.get("ranges").and_then(Value::as_array)
    {
        Some(items) if !items.is_empty() => items
            .iter()
            .filter_map(|item| {
                let start = item.get("start").and_then(Value::as_f64)?;
                let end = item.get("end").and_then(Value::as_f64)?;
                if !start.is_finite() || !end.is_finite() {
                    return None;
                }
                let start = start.max(0.0).floor() as usize;
                let end = end.max(start as f64).floor() as usize;
                (end > start).then_some(crate::mobile_points::Range { start, end })
            })
            .collect(),
        _ => vec![crate::mobile_points::Range {
            start,
            end: start + quote.encode_utf16().count(),
        }],
    };
    let mut ranges = Vec::new();
    for range in raw {
        if range.end > range.start {
            ranges.push(range);
        }
    }
    ranges
}

pub(crate) fn utf16_slice(units: &[u16], start: usize, end: usize) -> Option<String> {
    String::from_utf16(units.get(start..end)?).ok()
}

/// 对齐桌面 `remapAnchor(oldText, newText, anchor)`：用共享 `Change` 映射字符区间，
/// 保留上下文 prefix/suffix 与 stamp；原文删除导致区间为空时返回 None（清空锚点）。
pub(crate) fn remap_anchor(old_text: &str, new_text: &str, anchor: &Value) -> Option<Value> {
    let ranges = anchor_ranges(anchor);
    if ranges.is_empty() {
        return None;
    }
    if old_text == new_text {
        let mut out = anchor.clone();
        out["ranges"] = json!(ranges);
        return Some(out);
    }
    let new_units: Vec<u16> = new_text.encode_utf16().collect();
    let change = crate::mobile_points::Change::new(old_text, new_text);
    let mapped = change.apply(&ranges, false).ok()?;
    if mapped.is_empty() {
        return None;
    }
    let mut mapped = mapped;
    mapped.sort_by_key(|r| (r.start, r.end));
    let mut merged: Vec<crate::mobile_points::Range> = Vec::new();
    for range in &mapped {
        if let Some(last) = merged.last_mut() {
            if range.start <= last.end {
                last.end = last.end.max(range.end);
                continue;
            }
        }
        merged.push(range.clone());
    }
    let first = merged[0].start;
    let last = merged[merged.len() - 1].end;
    let quote = merged
        .iter()
        .map(|r| utf16_slice(&new_units, r.start, r.end))
        .collect::<Option<String>>()?;
    let mut out = anchor.clone();
    let obj = out.as_object_mut()?;
    obj.insert("ranges".to_owned(), json!(merged));
    obj.insert("quote".to_owned(), json!(quote));
    obj.insert("start".to_owned(), json!(first));
    obj.insert("stamp".to_owned(), json!(document_stamp(new_text)));
    obj.insert(
        "prefix".to_owned(),
        json!(utf16_slice(&new_units, first.saturating_sub(40), first)?),
    );
    obj.insert(
        "suffix".to_owned(),
        json!(utf16_slice(
            &new_units,
            last,
            new_units.len().min(last + 40)
        )?),
    );
    let old_quote = anchor.get("quote").and_then(Value::as_str).unwrap_or("");
    if merged.len() == 1 && quote == old_quote {
        let old_prefix = anchor.get("prefix").and_then(Value::as_str).unwrap_or("");
        let old_suffix = anchor.get("suffix").and_then(Value::as_str).unwrap_or("");
        let old_prefix_units: Vec<u16> = old_prefix.encode_utf16().collect();
        let old_suffix_units: Vec<u16> = old_suffix.encode_utf16().collect();
        let before_ok = old_prefix_units.is_empty()
            || first >= old_prefix_units.len()
                && new_units[first - old_prefix_units.len()..first] == old_prefix_units[..];
        let after_ok = old_suffix_units.is_empty()
            || last + old_suffix_units.len() <= new_units.len()
                && new_units[last..last + old_suffix_units.len()] == old_suffix_units[..];
        if !before_ok || !after_ok {
            if let Some(at) = locate_anchor(new_text, anchor) {
                if at != first {
                    let end = new_units.len().min(at + quote.encode_utf16().count());
                    obj.insert("ranges".to_owned(), json!([{"start": at, "end": end}]));
                    obj.insert("start".to_owned(), json!(at));
                    obj.insert(
                        "prefix".to_owned(),
                        json!(utf16_slice(&new_units, at.saturating_sub(40), at)?),
                    );
                    obj.insert(
                        "suffix".to_owned(),
                        json!(utf16_slice(&new_units, end, new_units.len().min(end + 40))?),
                    );
                }
            }
        }
    }
    Some(out)
}

/// 对齐桌面 `remapStored`：仅重映射属于该 section 的锚点；解析失败或 section 未变化则跳过。
pub(crate) fn remap_stored_anchor(
    raw: &str,
    old_content: &str,
    new_content: &str,
    old_answer: &str,
    new_answer: &str,
) -> Option<Option<String>> {
    let anchor: Value = serde_json::from_str(raw).ok()?;
    let answer = anchor.get("section").and_then(Value::as_str) == Some("answer");
    let (before, after) = if answer {
        (old_answer, new_answer)
    } else {
        (old_content, new_content)
    };
    if before == after {
        return None;
    }
    let next = remap_anchor(before, after, &anchor);
    Some(next.map(|value| js_json_value(&value)))
}

/// 对齐桌面 `anchorRepo.remapChildAnchors`：节点锚点、related 定向锚点与先修定向锚点。
pub(crate) fn remap_child_anchors(
    db: &Connection,
    node_id: &str,
    old_content: &str,
    new_content: &str,
    old_answer: &str,
    new_answer: &str,
) -> KnResult<()> {
    if old_content == new_content && old_answer == new_answer {
        return Ok(());
    }
    let mut stmt = db
        .prepare(
            "SELECT id,anchor FROM nodes \
             WHERE (source_id=?1 OR (source_id IS NULL AND parent_id=?1)) \
               AND anchor IS NOT NULL AND deleted_at IS NULL",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(map_sql_err)?;
    let mut updates = Vec::new();
    for row in rows {
        let (id, raw) = row.map_err(map_sql_err)?;
        if let Some(next) =
            remap_stored_anchor(&raw, old_content, new_content, old_answer, new_answer)
        {
            updates.push((id, next));
        }
    }
    drop(stmt);
    for (id, next) in updates {
        db.execute("UPDATE nodes SET anchor=?1 WHERE id=?2", params![next, id])
            .map_err(map_sql_err)?;
    }

    let mut stmt = db
        .prepare(
            "SELECT parent_id,child_id,anchor FROM card_relations \
             WHERE kind='related' AND source_id=?1 AND anchor IS NOT NULL",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut updates = Vec::new();
    for row in rows {
        let (parent, child, raw) = row.map_err(map_sql_err)?;
        if let Some(next) =
            remap_stored_anchor(&raw, old_content, new_content, old_answer, new_answer)
        {
            updates.push((parent, child, next));
        }
    }
    drop(stmt);
    for (parent, child, next) in updates {
        db.execute(
            "UPDATE card_relations SET anchor=?1 WHERE parent_id=?2 AND child_id=?3 AND kind='related'",
            params![next, parent, child],
        )
        .map_err(map_sql_err)?;
    }

    let mut stmt = db
        .prepare(
            "SELECT dependent_id,prerequisite_id, \
             CASE WHEN dependent_id=?1 THEN dependent_anchor ELSE prerequisite_anchor END AS anchor \
             FROM card_dependency_overrides \
             WHERE (dependent_id=?1 OR prerequisite_id=?1) AND mode='require' AND anchor IS NOT NULL",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut updates = Vec::new();
    for row in rows {
        let (dependent, prerequisite, raw) = row.map_err(map_sql_err)?;
        let Some(raw) = raw else { continue };
        if let Some(next) =
            remap_stored_anchor(&raw, old_content, new_content, old_answer, new_answer)
        {
            let column = if dependent == node_id {
                "dependent_anchor"
            } else {
                "prerequisite_anchor"
            };
            updates.push((column.to_owned(), dependent, prerequisite, next));
        }
    }
    drop(stmt);
    for (column, dependent, prerequisite, next) in updates {
        let sql = format!(
            "UPDATE card_dependency_overrides SET {column}=?1 WHERE dependent_id=?2 AND prerequisite_id=?3"
        );
        db.execute(&sql, params![next, dependent, prerequisite])
            .map_err(map_sql_err)?;
    }
    Ok(())
}
