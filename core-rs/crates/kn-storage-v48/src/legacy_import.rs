//! 安卓存量 JSON 快照（library_snapshot）向标准 Schema 48（library.sqlite + history.sqlite + fts.sqlite）的导入。
use std::collections::{HashMap, HashSet};

use kn_kernel::{KnError, KnResult, LegacyMigrationSummary};
use rusqlite::{params, Connection};
use serde_json::Value;

use crate::connection::{format_iso_utc, map_sql_err, now_millis};
use crate::fts::fts_index_sync;
use crate::invariants::assert_all_db_invariants;

fn str_field<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str)
}

fn i64_field(obj: &Value, key: &str, default: i64) -> i64 {
    obj.get(key).and_then(Value::as_i64).unwrap_or(default)
}

fn bool_field(obj: &Value, key: &str, default: bool) -> bool {
    obj.get(key).and_then(Value::as_bool).unwrap_or(default)
}


fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = raw.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn parse_box(value: &str) -> Option<Value> {
    let mut parts = value.split(',');
    let id = parts.next()?;
    if id.len() != 36 || !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return None;
    }
    let coords: Vec<f64> = (0..4).map(|_| parts.next()?.trim().parse::<f64>().ok()).collect::<Option<Vec<_>>>()?;
    if parts.next().is_some() {
        return None;
    }
    let (x, y, width, height) = (coords[0], coords[1], coords[2], coords[3]);
    if !(x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite())
        || x < 0.0 || y < 0.0 || width <= 0.0 || height <= 0.0
        || x + width > 1.0 + 1e-9 || y + height > 1.0 + 1e-9
    {
        return None;
    }
    Some(serde_json::json!({"id": id, "x": x, "y": y, "width": width, "height": height}))
}

fn parse_asset_embed(token: &str) -> Option<Value> {
    let rest = token.strip_prefix("![[asset:")?.strip_suffix("]]")?;
    if rest.len() < 64 || rest.contains('\n') || rest.contains('\r') {
        return None;
    }
    let id = &rest[..64];
    if !id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return None;
    }
    let mut display = rest[64..].strip_prefix('|').unwrap_or(&rest[64..]).to_string();
    let mut boxes: Vec<Value> = Vec::new();
    let mut mask: Option<Value> = None;
    if let Some(attr) = display.rsplit('|').next() {
        if let Some(raw) = attr.strip_prefix("ir-mask=") {
            if let Some(box_value) = parse_box(raw) {
                mask = Some(box_value);
                display = if display.len() > attr.len() { display[..display.len() - attr.len() - 1].to_string() } else { String::new() };
            }
        } else if let Some(raw) = attr.strip_prefix("ir-boxes=") {
            let parsed: Vec<Option<Value>> = raw.split(';').map(parse_box).collect();
            if parsed.iter().all(Option::is_some) && !parsed.is_empty() {
                let mut ids = HashSet::new();
                let list: Vec<Value> = parsed.into_iter().flatten().collect();
                if list.iter().all(|b| ids.insert(b["id"].as_str().unwrap_or("").to_string())) {
                    boxes = list;
                    display = if display.len() > attr.len() { display[..display.len() - attr.len() - 1].to_string() } else { String::new() };
                }
            }
        }
    }
    let mut name: Option<String> = None;
    if let Some(attr) = display.rsplit('|').next() {
        if let Some(raw) = attr.strip_prefix("ir-name=") {
            if let Some(decoded) = percent_decode(raw) {
                name = Some(decoded);
                display = if display.len() > attr.len() { display[..display.len() - attr.len() - 1].to_string() } else { String::new() };
            }
        }
    }
    let mut embed = serde_json::json!({"assetId": id, "display": display, "boxes": boxes, "mask": mask});
    if let Some(name) = name {
        embed["name"] = Value::String(name);
    }
    Some(embed)
}

/// 把旧安卓快照的 `![[asset:...]]` 正文解析为桌面同构的文档文本与附件对象。
fn legacy_document(source: &str) -> (String, String) {
    if !source.contains("![[asset:") {
        return (source.to_string(), "[]".to_string());
    }
    // 代码围栏内的标记按字面保留，与桌面 readLegacyDocument 一致。
    let mut literal_lines: Vec<(usize, usize)> = Vec::new();
    let mut offset = 0usize;
    let mut fence: Option<&str> = None;
    let mut block_start = 0usize;
    for line in source.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let marker = if trimmed.starts_with("```") { Some("```") } else if trimmed.starts_with("~~~") { Some("~~~") } else { None };
        if let Some(m) = marker {
            if fence == Some(m) {
                literal_lines.push((block_start, offset + line.len()));
                fence = None;
            } else if fence.is_none() {
                fence = Some(m);
                block_start = offset;
            }
        }
        offset += line.len();
    }
    if let Some(_) = fence {
        literal_lines.push((block_start, source.len()));
    }
    let bytes = source.as_bytes();
    let mut text = String::new();
    let mut objects: Vec<Value> = Vec::new();
    let mut cursor = 0usize;
    let mut utf16 = 0usize;
    let mut i = 0usize;
    while i + 10 <= bytes.len() {
        let Some(rel) = source[i..].find("![[asset:") else { break };
        let start = i + rel;
        let in_literal = literal_lines.iter().any(|(a, b)| start >= *a && start < *b);
        let end = source[start..].find("]]").map(|e| start + e + 2);
        let Some(end) = end else { break };
        let token = &source[start..end];
        let embed = if in_literal { None } else { parse_asset_embed(token) };
        let Some(embed) = embed else {
            i = start + 9;
            continue;
        };
        let seg = &source[cursor..start];
        text.push_str(seg);
        utf16 += seg.encode_utf16().count();
        objects.push(serde_json::json!({"at": utf16, "embed": embed}));
        text.push('\u{FFFC}');
        utf16 += 1;
        cursor = end;
        i = end;
    }
    text.push_str(&source[cursor..]);
    (text, Value::Array(objects).to_string())
}

pub fn migrate_legacy_snapshot_json(
    conn: &Connection,
    snapshot_json: &str,
) -> KnResult<LegacyMigrationSummary> {
    let root: Value = serde_json::from_str(snapshot_json)
        .map_err(|e| KnError::Serialization(format!("解析旧版快照 JSON 失败：{e}")))?;
    if !root.get("cards").is_some_and(Value::is_array) {
        return Err(KnError::InvalidInput("旧快照缺少 cards 数组".into()));
    }
    for key in [
        "folders",
        "decks",
        "systemFolders",
        "cards",
        "logs",
        "readingLogs",
        "relations",
        "prerequisites",
    ] {
        if let Some(items) = root.get(key) {
            let rows = items
                .as_array()
                .ok_or_else(|| KnError::InvalidInput(format!("旧快照字段不是数组：{key}")))?;
            let mut ids = HashSet::new();
            for row in rows {
                let id = match key {
                    "relations" | "prerequisites" => continue,
                    "logs" | "readingLogs" => {
                        if str_field(row, "nodeId")
                            .or_else(|| str_field(row, "node_id"))
                            .is_none_or(str::is_empty)
                        {
                            return Err(KnError::InvalidInput(format!(
                                "旧快照日志缺少节点：{key}"
                            )));
                        }
                        str_field(row, "eventId").or_else(|| str_field(row, "event_id"))
                    }
                    _ => str_field(row, "id"),
                };
                if id.is_none_or(|v| v.is_empty() || !ids.insert(v)) {
                    return Err(KnError::InvalidInput(format!(
                        "旧快照编号缺失或重复：{key}"
                    )));
                }
            }
        }
    }
    let now = now_millis();
    let iso = format_iso_utc(now);

    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }

    let result = (|| -> KnResult<LegacyMigrationSummary> {
        let mut summary = LegacyMigrationSummary {
            folders_imported: 0,
            decks_imported: 0,
            system_folders_imported: 0,
            cards_imported: 0,
            review_logs_imported: 0,
            reading_logs_imported: 0,
            relations_imported: 0,
            prerequisites_imported: 0,
        };

        // 1. 复习牌组
        if let Some(decks) = root.get("decks").and_then(Value::as_array) {
            for deck in decks {
                let Some(id) = str_field(deck, "id") else {
                    continue;
                };
                let parent_id = str_field(deck, "parentId");
                let title = str_field(deck, "title").unwrap_or("默认牌组");
                let pos = i64_field(deck, "position", 0);
                conn.execute(
                    "INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at)
                     VALUES(?1,?2,?3,?4,?5,?5)
                     ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,title=excluded.title,position=excluded.position,updated_at=excluded.updated_at",
                    params![id, parent_id, title, pos, now],
                )
                .map_err(map_sql_err)?;
                summary.decks_imported += 1;
            }
        }

        // 2. 体系目录
        if let Some(sfolders) = root.get("systemFolders").and_then(Value::as_array) {
            for sf in sfolders {
                let Some(id) = str_field(sf, "id") else {
                    continue;
                };
                let parent_id = str_field(sf, "parentId");
                let title = str_field(sf, "title").unwrap_or("默认体系");
                let pos = i64_field(sf, "position", 0);
                conn.execute(
                    "INSERT INTO system_folders(id,parent_id,title,position,created_at,updated_at)
                     VALUES(?1,?2,?3,?4,?5,?5)
                     ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,title=excluded.title,position=excluded.position,updated_at=excluded.updated_at",
                    params![id, parent_id, title, pos, now],
                )
                .map_err(map_sql_err)?;
                summary.system_folders_imported += 1;
            }
        }

        // 3. 待办文件夹（按父先子后或延迟外键插入）
        let mut live_folders: HashSet<String> = HashSet::new();
        live_folders.insert("folder:unfiled".to_string());
        let trash_items: Vec<&Value> = root
            .get("offlineTrash")
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default();
        let mut folder_items: Vec<&Value> = root
            .get("folders")
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default();
        folder_items.extend(trash_items.iter().copied().filter(|item| item.get("kind").is_none()));
        {
            // 先插入全部文件夹，再补父子关系，避免旧快照子目录排在父目录之前触发文件夹约束。
            for folder in &folder_items {
                let Some(id) = str_field(folder, "id") else {
                    continue;
                };
                let title = str_field(folder, "title").unwrap_or("默认");
                let pos = i64_field(folder, "position", 0);
                conn.execute(
                    "INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,position,metadata,created_at,updated_at,folder_id,study_ready,push_ready)
                     VALUES(?1,NULL,NULL,'folder',?2,'','',?3,'{}',?4,?4,NULL,0,0)
                     ON CONFLICT(id) DO UPDATE SET title=excluded.title,position=excluded.position,deleted_at=NULL,updated_at=excluded.updated_at",
                    params![id, title, pos, iso],
                )
                .map_err(map_sql_err)?;
                live_folders.insert(id.to_string());
                summary.folders_imported += 1;
            }
            for folder in &folder_items {
                let Some(id) = str_field(folder, "id") else {
                    continue;
                };
                let parent = str_field(folder, "parentId").filter(|p| *p != id && live_folders.contains(*p));
                conn.execute(
                    "UPDATE nodes SET parent_id=?2 WHERE id=?1",
                    params![id, parent],
                )
                .map_err(map_sql_err)?;
            }
        }

        // 4. 卡片（含排程、待办、体系、标签）
        let mut card_ids = HashMap::new();

        let mut card_items: Vec<&Value> = root
            .get("cards")
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default();
        card_items.extend(trash_items.iter().copied().filter(|item| item.get("kind").is_some()));
        {
            for card in &card_items {
                if let Some(id) = str_field(card, "id") {
                    if live_folders.contains(id) {
                        return Err(KnError::InvalidInput("旧快照卡片与文件夹编号冲突".into()));
                    }
                    card_ids.insert(id, str_field(card, "kind") == Some("cloze"));
                }
            }
            for card in &card_items {
                let Some(id) = str_field(card, "id") else {
                    continue;
                };
                let kind = match str_field(card, "kind").unwrap_or("topic") {
                    "cloze" => "cloze",
                    "material" => "material",
                    _ => "topic",
                };
                let folder_candidate = str_field(card, "folderId").unwrap_or("folder:unfiled");
                let folder_id = if live_folders.contains(folder_candidate) {
                    folder_candidate
                } else {
                    "folder:unfiled"
                };
                let parent_id = match str_field(card, "parentId") {
                    Some(pid) if card_ids.contains_key(pid) || live_folders.contains(pid) => pid,
                    _ => folder_id,
                };
                let title = str_field(card, "title").unwrap_or("");
                let (content, content_objects) = legacy_document(str_field(card, "content").unwrap_or(""));
                let (answer, answer_objects) = legacy_document(str_field(card, "answer").unwrap_or(""));
                let content = content.as_str();
                let answer = answer.as_str();
                let pos = i64_field(card, "position", 0);
                let rev = i64_field(card, "revision", 1);
                let priority = card
                    .get("priority")
                    .and_then(Value::as_i64)
                    .map(|p| p.clamp(0, 10));
                let created_at = str_field(card, "createdAt").unwrap_or(&iso);
                let updated_iso = format_iso_utc(i64_field(card, "updatedAt", now));
                let updated_at = str_field(card, "updatedAt").unwrap_or(&updated_iso);
                conn.execute(
                    "INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,content_objects,answer_objects,position,revision,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready)
                     VALUES(?1,?2,NULL,?3,?4,?5,?6,?7,?8,?9,?10,'{}',?11,?12,?13,?14,1,1)
                     ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,kind=excluded.kind,title=excluded.title,content=excluded.content,answer=excluded.answer,content_objects=excluded.content_objects,answer_objects=excluded.answer_objects,position=excluded.position,revision=excluded.revision,updated_at=excluded.updated_at,folder_id=excluded.folder_id,priority=excluded.priority,deleted_at=NULL",
                    params![id, parent_id, kind, title, content, answer, content_objects, answer_objects, pos, rev, created_at, updated_at, folder_id, priority],
                )
                .map_err(map_sql_err)?;

                if let Some(tags) = card.get("tags").and_then(Value::as_array) {
                    for tag in tags.iter().filter_map(Value::as_str) {
                        let clean = tag.trim();
                        if !clean.is_empty() {
                            conn.execute(
                                "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?1,?2)",
                                params![id, clean],
                            )
                            .map_err(map_sql_err)?;
                        }
                    }
                }

                if kind == "cloze" {
                    let deck_id = str_field(card, "deckId").unwrap_or("review-deck:default");
                    let enabled = i64::from(bool_field(card, "enabled", true));
                    let stage = i64_field(card, "stage", 0);
                    let due_at = i64_field(card, "dueAt", now);
                    let buried = i64_field(card, "buriedUntil", 0);
                    let algo_ver =
                        str_field(card, "algorithmVersion").unwrap_or("ts-fsrs/6.0.0:FSRS-6");
                    let state_json = card
                        .get("state")
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| "{}".to_string());
                    conn.execute(
                        "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id,folder_id,buried_until,eligible,day_learning)
                         VALUES(?1,'fsrs',?2,?3,?4,?5,0,?6,?7,?8,?9,?10,1,0)
                         ON CONFLICT(node_id) DO UPDATE SET algorithm_version=excluded.algorithm_version,state=excluded.state,due_at=excluded.due_at,enabled=excluded.enabled,stage=excluded.stage,review_deck_id=excluded.review_deck_id,folder_id=excluded.folder_id,buried_until=excluded.buried_until",
                        params![id, algo_ver, state_json, due_at, enabled, now, stage, deck_id, folder_id, buried],
                    )
                    .map_err(map_sql_err)?;
                } else {
                    let last = card.get("readingLastAt").and_then(Value::as_i64);
                    let position = i64_field(card, "readingPosition", 0);
                    let r_enabled = i64::from(bool_field(card, "readingEnabled", true));
                    let r_due = i64_field(card, "readingDueAt", now);
                    let r_ivl = i64_field(card, "readingIntervalMs", 86_400_000);
                    let r_reps = i64_field(card, "readingReps", 0);
                    let r_buried = i64_field(card, "readingBuriedUntil", 0);
                    conn.execute(
                        "INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,folder_id,buried_until,eligible,reading_position)
                         VALUES(?1,?2,?3,?4,?8,?5,0,?6,?7,1,?9)
                         ON CONFLICT(node_id) DO UPDATE SET due_at=excluded.due_at,interval_ms=excluded.interval_ms,reps=excluded.reps,last_read_at=excluded.last_read_at,reading_position=excluded.reading_position,enabled=excluded.enabled,folder_id=excluded.folder_id,buried_until=excluded.buried_until",
                        params![id, r_due, r_ivl, r_reps, r_enabled, folder_id, r_buried,last,position],
                    )
                    .map_err(map_sql_err)?;
                }

                let explicit_system = str_field(card, "systemFolderId").filter(|v| !v.is_empty());
                // 与正常新建/改型一致：提取卡未指定体系归属时自动进入默认体系文件夹。
                let sys_folder = explicit_system.or(if kind == "material" {
                    Some("system-folder:default")
                } else {
                    None
                });
                if let Some(sys_folder) = sys_folder {
                    let sys_parent = str_field(card, "systemParentId")
                        .filter(|p| card_ids.contains_key(*p) && *p != id);
                    let sys_pos = i64_field(card, "systemPosition", pos);
                    conn.execute(
                        "INSERT INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at)
                         VALUES(?1,?2,?3,?4,?5)
                         ON CONFLICT(node_id) DO UPDATE SET folder_id=excluded.folder_id,parent_card_id=excluded.parent_card_id,position=excluded.position,updated_at=excluded.updated_at",
                        params![id, sys_folder, sys_parent, sys_pos, now],
                    )
                    .map_err(map_sql_err)?;
                }

                fts_index_sync(conn, id, false)?;
                summary.cards_imported += 1;
            }
        }

        crate::legacy_edges::import_edges(conn, &root, &card_ids, &mut summary)?;

        // 4b. 回收站：旧快照把已删除项放在 offlineTrash，需恢复为节点+trash 行并停用其队列。
        if let Some(default_at) = root.get("offlineDefaultTrashAt").and_then(Value::as_i64) {
            conn.execute(
                "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,restored_at,purged_at)
                 SELECT id,?1,parent_id,kind,title,NULL,NULL FROM nodes WHERE id='folder:unfiled'
                 ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,restored_at=NULL,purged_at=NULL",
                params![default_at],
            )
            .map_err(map_sql_err)?;
        }
        for item in &trash_items {
            let Some(id) = str_field(item, "id") else {
                continue;
            };
            if id == "folder:unfiled" {
                continue;
            }
            let stamp = i64_field(item, "trashAt", now);
            conn.execute(
                "UPDATE nodes SET deleted_at=?2 WHERE id=?1",
                params![id, iso],
            )
            .map_err(map_sql_err)?;
            conn.execute("UPDATE review_cards SET enabled=0 WHERE node_id=?1", params![id])
                .map_err(map_sql_err)?;
            conn.execute("UPDATE reading_state SET enabled=0 WHERE node_id=?1", params![id])
                .map_err(map_sql_err)?;
            conn.execute(
                "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,restored_at,purged_at)
                 SELECT id,?2,parent_id,kind,title,NULL,NULL FROM nodes WHERE id=?1
                 ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,parent_id=excluded.parent_id,kind=excluded.kind,title=excluded.title,restored_at=NULL,purged_at=NULL",
                params![id, stamp],
            )
            .map_err(map_sql_err)?;
        }

        // 5. 复习与阅读日志写入 hist 库
        if let Some(logs) = root.get("logs").and_then(Value::as_array) {
            for log in logs {
                let Some(eid) = str_field(log, "eventId").or_else(|| str_field(log, "event_id"))
                else {
                    continue;
                };
                let Some(nid) = str_field(log, "nodeId").or_else(|| str_field(log, "node_id"))
                else {
                    continue;
                };
                let at = i64_field(log, "reviewedAt", i64_field(log, "reviewed_at", now));
                let rating = i64_field(log, "rating", 3).clamp(1, 4);
                let ver = str_field(log, "algorithmVersion").unwrap_or("ts-fsrs/6.0.0:FSRS-6");
                let before = log
                    .get("beforeState")
                    .or_else(|| log.get("before_state"))
                    .map(Value::to_string)
                    .unwrap_or_else(|| "{}".to_string());
                let after = log
                    .get("afterState")
                    .or_else(|| log.get("after_state"))
                    .map(Value::to_string)
                    .unwrap_or_else(|| "{}".to_string());
                let details = log
                    .get("details")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "{}".to_string());
                let undone = log
                    .get("undoneAt")
                    .or_else(|| log.get("undone_at"))
                    .and_then(Value::as_i64);
                conn.execute(
                    "INSERT OR IGNORE INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                    params![eid, nid, at, rating, ver, before, after, details, undone],
                )
                .map_err(map_sql_err)?;
                summary.review_logs_imported += 1;
            }
        }
        if let Some(rlogs) = root.get("readingLogs").and_then(Value::as_array) {
            for log in rlogs {
                let Some(eid) = str_field(log, "eventId").or_else(|| str_field(log, "event_id"))
                else {
                    continue;
                };
                let Some(nid) = str_field(log, "nodeId").or_else(|| str_field(log, "node_id"))
                else {
                    continue;
                };
                let at = i64_field(log, "reviewedAt", i64_field(log, "reviewed_at", now));
                let action = str_field(log, "action").unwrap_or("read");
                let before = log
                    .get("beforeState")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "{}".to_string());
                let after = log
                    .get("afterState")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "{}".to_string());
                let undone = log.get("undoneAt").and_then(Value::as_i64);
                conn.execute(
                    "INSERT OR IGNORE INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7)",
                    params![eid, nid, at, action, before, after, undone],
                )
                .map_err(map_sql_err)?;
                summary.reading_logs_imported += 1;
            }
        }

        // 6. 设置与牌组配置
        if let Some(settings) = root.get("settings") {
            conn.execute(
                "INSERT INTO settings(key,value) VALUES('studySettings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![settings.to_string()],
            )
            .map_err(map_sql_err)?;
        }
        if let Some(deck_settings) = root.get("deckSettings").and_then(Value::as_object) {
            for (id, overrides) in deck_settings {
                let Some(obj) = overrides.as_object() else {
                    continue;
                };
                if obj.is_empty() {
                    continue;
                }
                let exists: bool = conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1)",
                        params![id],
                        |r| r.get(0),
                    )
                    .map_err(map_sql_err)?;
                if !exists {
                    continue;
                }
                conn.execute(
                    "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,?2,?3)
                     ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at",
                    params![id, Value::Object(obj.clone()).to_string(), now],
                )
                .map_err(map_sql_err)?;
            }
        }

        let inv = assert_all_db_invariants(conn)?;
        if !inv.ok {
            return Err(KnError::IntegrityViolation(format!(
                "旧快照迁移后不变量校验失败：{:?}",
                inv.violations
            )));
        }
        Ok(summary)
    })();

    if own_tx {
        if result.is_ok() {
            if let Err(err) = conn.execute_batch("COMMIT") {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(map_sql_err(err));
            }
        } else {
            let _ = conn.execute_batch("ROLLBACK");
        }
    }
    result
}
