//! 挂载端内容删除/恢复执行：节点捕获与文档嵌入解析（由 `mobile_content_deletion_exec` 拆分子模块）。
use super::*;

/// 对齐桌面 `ContentJournal.insert`：已存在不重复插入，按序推进序号并写入版本与来源名。
pub(crate) fn insert_version(db: &Connection, version: &Value) -> KnResult<bool> {
    let id = version
        .get("id")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| invalid("卡片版本编号无效。"))?;
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_content_versions WHERE version_id=?1)",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if exists {
        return Ok(false);
    }
    let node_id = version
        .get("nodeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let parents = version.get("parents").cloned().unwrap_or_else(|| json!([]));
    let value = version.get("value").cloned().unwrap_or(Value::Null);
    let sequence = setting_or_null(db, "syncContentSequence")?;
    let next = js_to_number(Some(&sequence)) + 1.0;
    if !next.is_finite() || next.fract() != 0.0 || next.abs() > MAX_SAFE_INTEGER || next <= 0.0 {
        return Err(invalid("内容版本序号超出范围"));
    }
    let seq = next as i64;
    let clear = local_clear_id(db, node_id)?;
    let stored = stored_value(&value, clear.as_deref());
    let created_at = version
        .get("createdAt")
        .cloned()
        .unwrap_or_else(|| json!(now_ms()));
    let origin = version
        .get("originDeviceName")
        .cloned()
        .unwrap_or(Value::Null);
    let writes = vec![
        json!({
            "type": "insertVersion",
            "versionId": id,
            "nodeId": node_id,
            "parentsJson": js_json_value(&parents),
            "valueJson": js_json_value(&stored),
            "createdAt": created_at,
            "seq": seq,
            "originDeviceName": origin,
        }),
        json!({"type": "setSetting", "key": "syncContentSequence", "value": seq}),
    ];
    crate::mobile_content_journal::apply_writes(db, &writes)?;
    Ok(true)
}

// ---------- 脏节点捕获 ----------

pub(crate) fn capture_node_input(db: &Connection, node_id: &str) -> KnResult<Value> {
    let row = db
        .query_row(
            "SELECT kind,parent_id,source_id,title,content,answer,content_objects,answer_objects,anchor,position,priority,deleted_at FROM nodes WHERE id=?1",
            [node_id],
            |r| {
                Ok(json!({
                    "kind": r.get::<_, String>(0)?,
                    "parent_id": r.get::<_, Option<String>>(1)?,
                    "source_id": r.get::<_, Option<String>>(2)?,
                    "title": r.get::<_, String>(3)?,
                    "content": r.get::<_, String>(4)?,
                    "answer": r.get::<_, String>(5)?,
                    "content_objects": r.get::<_, Option<String>>(6)?,
                    "answer_objects": r.get::<_, Option<String>>(7)?,
                    "anchor": r.get::<_, Option<String>>(8)?,
                    "position": sql_value_to_json(r.get::<_, rusqlite::types::Value>(9)?),
                    "priority": sql_value_to_json(r.get::<_, rusqlite::types::Value>(10)?),
                    "deleted_at": r.get::<_, Option<String>>(11)?,
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let local = db
        .query_row(
            "SELECT v.version_id,v.node_id,v.parents,v.value,v.created_at, \
             (SELECT json_extract(value,'$') FROM settings WHERE key='syncContentOrigin:'||v.version_id) AS origin_name \
             FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id WHERE l.node_id=?1",
            [node_id],
            |r| {
                let created: Option<i64> = r.get(4)?;
                Ok(json!({
                    "version_id": r.get::<_, String>(0)?,
                    "node_id": r.get::<_, String>(1)?,
                    "parents": r.get::<_, String>(2)?,
                    "value": r.get::<_, String>(3)?,
                    "created_at": created.map_or(Value::Null, |value| json!(value)),
                    "origin_name": r.get::<_, Option<String>>(5)?,
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let mut stmt = db
        .prepare("SELECT version_id FROM sync_content_versions WHERE node_id=?1")
        .map_err(map_sql_err)?;
    let existing: Vec<String> = stmt
        .query_map([node_id], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    let todo_start = setting_or_null(db, &format!("todoStart:{node_id}"))?;
    let todo_adjustment = setting_or_null(db, &format!("todoAdjustment:{node_id}"))?;
    let kind_transition = setting_or_null(db, &format!("kindTransition:{node_id}"))?;
    let reading = db
        .query_row(
            "SELECT enabled,last_read_at,due_at FROM reading_state WHERE node_id=?1",
            [node_id],
            |r| {
                Ok(json!({
                    "enabled": sql_value_to_json(r.get::<_, rusqlite::types::Value>(0)?),
                    "last_read_at": sql_value_to_json(r.get::<_, rusqlite::types::Value>(1)?),
                    "due_at": sql_value_to_json(r.get::<_, rusqlite::types::Value>(2)?),
                }))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let at = todo_adjustment
        .get("cycle")
        .and_then(|c| c.get("at"))
        .and_then(Value::as_i64);
    let todo_event = match at {
        Some(at) => db
            .query_row(
                "SELECT event_id,after_state FROM reading_log WHERE node_id=?1 AND reviewed_at=?2 AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1",
                params![node_id, at],
                |r| {
                    Ok(json!({
                        "event_id": r.get::<_, String>(0)?,
                        "after_state": r.get::<_, String>(1)?,
                    }))
                },
            )
            .optional()
            .map_err(map_sql_err)?,
        None => None,
    };
    Ok(json!({
        "nodeId": node_id,
        "row": row,
        "local": local,
        "existing": existing,
        "settings": {
            "todoStart": todo_start,
            "todoAdjustment": todo_adjustment,
            "kindTransition": kind_transition,
        },
        "clearId": local_clear_id(db, node_id)?,
        "reading": reading,
        "todoEvent": todo_event,
    }))
}

/// 对齐桌面 `captureIfDirty(nodeId)`：仅捕获指定脏节点。
pub(crate) fn capture_if_dirty(
    db: &Connection,
    node_id: &str,
    version_hash: VersionHash,
) -> KnResult<()> {
    let dirty: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_content_dirty WHERE node_id=?1)",
            [node_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !dirty {
        return Ok(());
    }
    let node = capture_node_input(db, node_id)?;
    let plan = crate::mobile_content_write_capture::plan_content_capture_dirty(
        &json!({
            "now": now_ms(),
            "published": false,
            "ascending": true,
            "deviceName": setting_or_null(db, "syncDeviceName")?,
            "sequence": setting_or_null(db, "syncContentSequence")?,
            "nodes": [node],
        }),
        version_hash,
    )?;
    let writes = plan
        .get("writes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    crate::mobile_content_journal::apply_writes(db, &writes)?;
    Ok(())
}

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
        "x": crate::mobile_content_write::number_json(x),
        "y": crate::mobile_content_write::number_json(y),
        "width": crate::mobile_content_write::number_json(width),
        "height": crate::mobile_content_write::number_json(height),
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
