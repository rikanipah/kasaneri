//! 挂载端内容应用执行：正文投影、附件与删除历史辅助（由 `mobile_content_apply_exec` 拆分子模块）。
use super::*;

// ---------- 内容对象转换（对齐桌面 readLegacyDocument / storeDocuments） ----------

pub(crate) fn is_lower_hex_byte(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

pub(crate) fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let high = (bytes[i + 1] as char).to_digit(16)?;
            let low = (bytes[i + 2] as char).to_digit(16)?;
            out.push((high * 16 + low) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(crate) fn js_number(text: &str) -> Option<f64> {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return Some(0.0);
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix("0x") {
        return u64::from_str_radix(hex, 16).ok().map(|value| value as f64);
    }
    match lower.as_str() {
        "infinity" | "+infinity" => return Some(f64::INFINITY),
        "-infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    trimmed.parse::<f64>().ok()
}

pub(crate) fn parse_box(value: &str) -> Option<Value> {
    let parts: Vec<&str> = value.split(',').collect();
    if parts.len() != 5 {
        return None;
    }
    let mut coords = [0f64; 4];
    for (i, part) in parts[1..].iter().enumerate() {
        if js_trim(part).is_empty() {
            return None;
        }
        coords[i] = js_number(part)?;
    }
    let id = parts[0];
    let id_ok = id.len() == 36
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-');
    let [x, y, width, height] = coords;
    let valid = id_ok
        && coords.iter().all(|v| v.is_finite())
        && x >= 0.0
        && y >= 0.0
        && width > 0.0
        && height > 0.0
        && x + width <= 1.0 + 1e-9
        && y + height <= 1.0 + 1e-9;
    if !valid {
        return None;
    }
    Some(json!({
        "id": id,
        "x": number_json(x),
        "y": number_json(y),
        "width": number_json(width),
        "height": number_json(height),
    }))
}

/// 对齐桌面 `parseAssetEmbed`：解析已匹配的 `![[asset:...]]` 标记为嵌入对象。
pub(crate) fn parse_embed(asset_id: &str, display_raw: &str) -> Value {
    let mut display = display_raw.to_owned();
    let parts: Vec<&str> = display_raw.split('|').collect();
    let attribute = parts.last().copied().unwrap_or("");
    let mut boxes: Vec<Value> = Vec::new();
    let mut mask = Value::Null;
    if let Some(rest) = attribute.strip_prefix("ir-mask=") {
        if let Some(parsed) = parse_box(rest) {
            mask = parsed;
            display = parts[..parts.len() - 1].join("|");
        }
    } else if let Some(rest) = attribute.strip_prefix("ir-boxes=") {
        let parsed: Vec<Option<Value>> = rest.split(';').map(parse_box).collect();
        let mut ids = HashSet::new();
        let all_ok = parsed.iter().all(Option::is_some)
            && parsed.iter().flatten().all(|item| {
                ids.insert(
                    item.get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                )
            });
        if all_ok && !parsed.is_empty() {
            boxes = parsed.into_iter().flatten().collect();
            display = parts[..parts.len() - 1].join("|");
        }
    }
    let display_parts: Vec<&str> = display.split('|').collect();
    let last = display_parts.last().copied().unwrap_or("");
    let mut name: Option<String> = None;
    if let Some(rest) = last.strip_prefix("ir-name=") {
        if let Some(decoded) = decode_uri_component(rest) {
            name = Some(decoded);
            display = display_parts[..display_parts.len() - 1].join("|");
        }
    }
    let mut embed = Map::new();
    embed.insert("assetId".to_owned(), Value::String(asset_id.to_owned()));
    embed.insert("display".to_owned(), Value::String(display));
    embed.insert("boxes".to_owned(), Value::Array(boxes));
    embed.insert("mask".to_owned(), mask);
    if let Some(name) = name {
        embed.insert("name".to_owned(), Value::String(name));
    }
    Value::Object(embed)
}

pub(crate) fn match_embed(text: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    let after = start.checked_add(9)?;
    if bytes.len() < after + 64
        || !bytes[after..after + 64]
            .iter()
            .all(|b| is_lower_hex_byte(*b))
    {
        return None;
    }
    let pos = after + 64;
    if bytes.get(pos) == Some(&b'|') {
        let display_start = pos + 1;
        let mut end = display_start;
        while end < bytes.len() && !matches!(bytes[end], b']' | b'\r' | b'\n') {
            end += 1;
        }
        if bytes.get(end) != Some(&b']') || bytes.get(end + 1) != Some(&b']') {
            return None;
        }
        Some((&text[display_start..end], end + 2))
    } else {
        if bytes.get(pos) != Some(&b']') || bytes.get(pos + 1) != Some(&b']') {
            return None;
        }
        Some(("", pos + 2))
    }
}

/// 对齐桌面 `storeDocuments` 的正文投影：把旧式附件标记转为对象占位与对象数组。
pub(crate) fn store_document(text: &str) -> (String, String) {
    let mut raw = String::new();
    let mut objects: Vec<Value> = Vec::new();
    let mut tracked: usize = 0;
    let mut cursor: usize = 0;
    let mut search: usize = 0;
    while let Some(rel) = text[search..].find("![[asset:") {
        let start = search + rel;
        let Some((display_raw, end)) = match_embed(text, start) else {
            search = start + 1;
            continue;
        };
        let segment = &text[cursor..start];
        if !segment.is_empty() {
            raw.push_str(segment);
            tracked += segment.encode_utf16().count();
        }
        let asset_id = &text[start + 9..start + 9 + 64];
        let embed = parse_embed(asset_id, display_raw);
        objects.push(json!({"at": tracked, "embed": embed}));
        raw.push('\u{FFFC}');
        tracked += 1;
        cursor = end;
        search = end;
    }
    if objects.is_empty() {
        return (text.to_owned(), "[]".to_owned());
    }
    raw.push_str(&text[cursor..]);
    (raw, js_json_value(&Value::Array(objects)))
}

// ---------- 附件与历史辅助 ----------

pub(crate) fn is_version_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(is_lower_hex_byte)
}

pub(crate) fn local_content_asset(db: &Connection, id: &str) -> KnResult<bool> {
    if !is_version_digest(id) {
        return Ok(false);
    }
    let Some(root) = db
        .path()
        .and_then(|path| std::path::Path::new(path).parent())
        .map(|p| p.to_path_buf())
    else {
        return Ok(false);
    };
    let row: Option<(String, i64)> = db
        .query_row(
            "SELECT relative_path,size FROM assets WHERE id=?1 AND size>=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((relative, size)) = row else {
        return Ok(false);
    };
    Ok(crate::asset_files::resolve(&root, id, &relative, size as u64).is_some())
}

pub(crate) fn missing_attachments(
    db: &Connection,
    content: &str,
    answer: &str,
) -> KnResult<Vec<String>> {
    let plan = crate::mobile_content_apply::plan_content_asset_ids(&json!({
        "content": content,
        "answer": answer,
    }))?;
    let mut out = Vec::new();
    for id in plan
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str))
        .into_iter()
        .flatten()
    {
        if !local_content_asset(db, id)? {
            out.push(id.to_owned());
        }
    }
    Ok(out)
}

pub(crate) fn has_deletion_schedule_conflict(db: &Connection, node_id: &str) -> KnResult<bool> {
    let sql = "SELECT 1 FROM settings \
        WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value) \
          AND json_extract(value,'$.detail.nodeId')=?1 AND json_extract(value,'$.archived')=0 \
        UNION ALL SELECT 1 FROM ( \
          SELECT 1 FROM review_log WHERE node_id=?1 AND undone_at IS NULL AND algorithm_version<>'anki:historical' \
          GROUP BY reviewed_at HAVING count(*)>1 \
        ) UNION ALL SELECT 1 FROM ( \
          SELECT 1 FROM reading_log WHERE node_id=?1 AND undone_at IS NULL \
          GROUP BY reviewed_at HAVING count(*)>1 \
        ) LIMIT 1";
    let found: Option<i64> = db
        .query_row(sql, [node_id], |r| r.get(0))
        .optional()
        .map_err(map_sql_err)?;
    Ok(found.is_some())
}

pub(crate) fn read_deletion_events(db: &Connection, node_id: &str) -> KnResult<Vec<Value>> {
    let mut stmt = db
        .prepare(
            "SELECT event_id,undone_at FROM review_log WHERE node_id=?1 \
             UNION ALL SELECT event_id,undone_at FROM reading_log WHERE node_id=?1",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok(json!({
                "event_id": r.get::<_, String>(0)?,
                "undone_at": r.get::<_, Option<i64>>(1)?,
            }))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql_err)?);
    }
    Ok(out)
}

pub(crate) fn deletion_history_ok(
    db: &Connection,
    node_id: &str,
    expected: Option<&Value>,
    version_hash: VersionHash,
) -> KnResult<bool> {
    let conflict = has_deletion_schedule_conflict(db, node_id)?;
    let rows = if conflict {
        Vec::new()
    } else {
        read_deletion_events(db, node_id)?
    };
    let plan = crate::mobile_content_deletion::plan_content_deletion_op(
        "planContentDeletionHistory",
        &json!({
            "conflict": conflict,
            "rows": rows,
            "hasExpected": expected.is_some(),
            "expected": expected.cloned().unwrap_or(Value::Null),
        }),
        version_hash,
    )
    .ok_or_else(|| invalid("删除历史计划缺失。"))??;
    Ok(plan.get("status").and_then(Value::as_str) == Some("ok"))
}
