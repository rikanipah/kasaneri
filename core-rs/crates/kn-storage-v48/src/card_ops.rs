//! 单卡读写、创建与跨三区卡片检索（直接面向 Schema 48 真相表与 FTS5 trigram）。
use kn_kernel::{
    BrowseCardRow, BrowsePage, BrowseRequest, CardCreateRequest, CardDetail, CardSaveRequest,
    KnError, KnResult,
};
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use crate::connection::{format_iso_utc, map_sql_err, now_millis};
use crate::fts::fts_index_sync;

pub(crate) fn now_iso_utc() -> String {
    format_iso_utc(now_millis())
}

fn load_node_tags(conn: &Connection, id: &str) -> KnResult<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT tag FROM node_tags WHERE node_id=?1 ORDER BY tag")
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![id], |r| r.get(0))
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

pub fn card_get(conn: &Connection, id: &str) -> KnResult<Option<CardDetail>> {
    let row = conn
        .query_row(
            "SELECT n.id, n.parent_id, n.folder_id, n.source_id, n.kind, n.title,
               n.content, n.answer, n.content_objects, n.answer_objects, n.anchor,
               n.position, n.priority, n.revision, n.metadata, n.created_at, n.updated_at, n.deleted_at,
               rc.review_deck_id, rc.stage, rc.due_at, rc.enabled, rc.state,
               rs.due_at, rs.interval_ms, rs.reps, rs.enabled,
               sc.folder_id, sc.parent_card_id
             FROM nodes n
             LEFT JOIN review_cards rc ON rc.node_id=n.id
             LEFT JOIN reading_state rs ON rs.node_id=n.id
             LEFT JOIN system_cards sc ON sc.node_id=n.id
             WHERE n.id=?1",
            params![id],
            |r| {
                Ok(CardDetail {
                    id: r.get(0)?,
                    parent_id: r.get(1)?,
                    folder_id: r.get(2)?,
                    source_id: r.get(3)?,
                    kind: r.get(4)?,
                    title: r.get(5)?,
                    content: r.get(6)?,
                    answer: r.get(7)?,
                    content_objects: r.get(8)?,
                    answer_objects: r.get(9)?,
                    anchor: r.get(10)?,
                    position: r.get(11)?,
                    priority: r.get(12)?,
                    revision: r.get(13)?,
                    metadata: r.get(14)?,
                    created_at: r.get(15)?,
                    updated_at: r.get(16)?,
                    deleted_at: r.get(17)?,
                    tags: Vec::new(),
                    review_deck_id: r.get(18)?,
                    review_stage: r.get(19)?,
                    review_due_at: r.get(20)?,
                    review_enabled: r.get(21)?,
                    review_state_json: r.get(22)?,
                    reading_due_at: r.get(23)?,
                    reading_interval_ms: r.get(24)?,
                    reading_reps: r.get(25)?,
                    reading_enabled: r.get(26)?,
                    system_folder_id: r.get(27)?,
                    system_parent_id: r.get(28)?,
                })
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    match row {
        Some(mut card) => {
            card.tags = load_node_tags(conn, id)?;
            Ok(Some(card))
        }
        None => Ok(None),
    }
}

pub fn card_save(conn: &Connection, req: &CardSaveRequest) -> KnResult<CardDetail> {
    let existing = card_get(conn, &req.id)?
        .ok_or_else(|| KnError::InvalidInput(format!("找不到卡片：{}", req.id)))?;
    let title = req.title.as_deref().unwrap_or(&existing.title);
    let content = req.content.as_deref().unwrap_or(&existing.content);
    let answer = req.answer.as_deref().unwrap_or(&existing.answer);
    let content_objects = req
        .content_objects
        .as_deref()
        .unwrap_or(&existing.content_objects);
    let answer_objects = req
        .answer_objects
        .as_deref()
        .unwrap_or(&existing.answer_objects);
    let metadata = req.metadata.as_deref().unwrap_or(&existing.metadata);
    let priority = req.priority.unwrap_or(existing.priority);
    let updated_at = now_iso_utc();

    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<()> {
        conn.execute(
            "UPDATE nodes SET title=?1, content=?2, answer=?3, content_objects=?4, answer_objects=?5,
               metadata=?6, priority=?7, revision=revision+1, updated_at=?8 WHERE id=?9",
            params![
                title,
                content,
                answer,
                content_objects,
                answer_objects,
                metadata,
                priority,
                updated_at,
                req.id
            ],
        )
        .map_err(map_sql_err)?;
        if let Some(tags) = &req.tags {
            replace_tags(conn, &req.id, tags)?;
        }
        crate::assets::sync(
            conn,
            &req.id,
            content,
            answer,
            content_objects,
            answer_objects,
        )?;
        fts_index_sync(conn, &req.id, req.defer_fts.unwrap_or(false))?;
        Ok(())
    })();
    if own_tx {
        match &res {
            Ok(()) => conn.execute_batch("COMMIT").map_err(map_sql_err)?,
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    res?;
    card_get(conn, &req.id)?.ok_or_else(|| KnError::Internal("保存后无法读回卡片".to_string()))
}

/// UUID v7 的进程共享计数器保证同一用途在同毫秒及系统时钟回拨时仍按生成顺序递增。
pub fn new_card_id(diary: bool) -> String {
    let prefix = if diary { "0001" } else { "0000" };
    format!("{prefix}-{}", Uuid::now_v7())
}

/// 传入实际日对应的存活卡 ID。缺失或已删除时由入口创建新日记。
pub fn diary_target(live_id: Option<&str>) -> Option<&str> {
    live_id.filter(|id| {
        id.len() == 41
            && id
                .strip_prefix("0001-")
                .and_then(|raw| Uuid::parse_str(raw).ok())
                .is_some_and(|uuid| uuid.get_version_num() == 7)
    })
}

pub fn card_create(conn: &Connection, req: &CardCreateRequest) -> KnResult<CardDetail> {
    if !["topic", "material", "cloze", "folder"].contains(&req.kind.as_str()) {
        return Err(KnError::InvalidInput(format!("无效节点类型：{}", req.kind)));
    }
    let id = req.id.clone().unwrap_or_else(|| match req.kind.as_str() {
        "folder" => Uuid::new_v4().to_string(),
        _ => new_card_id(false),
    });
    let now = req.now_ms.unwrap_or_else(now_millis);
    let iso = now_iso_utc();
    let position = req.position.unwrap_or(0);
    let content = req.content.as_deref().unwrap_or("");
    let answer = req.answer.as_deref().unwrap_or("");
    let folder_id: Option<String> = if req.kind == "folder" {
        None
    } else if let Some(fid) = &req.folder_id {
        Some(fid.clone())
    } else {
        let p: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT kind, folder_id FROM nodes WHERE id=?1 AND deleted_at IS NULL",
                params![req.parent_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(map_sql_err)?;
        match p {
            Some((k, _)) if k == "folder" => Some(req.parent_id.clone()),
            Some((_, Some(fid))) => Some(fid),
            _ => Some("folder:unfiled".to_string()),
        }
    };
    let study_ready: i64 = if req.kind == "folder" { 0 } else { 1 };

    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<()> {
        let parent_opt = if req.kind == "folder" && req.parent_id.is_empty() {
            None
        } else {
            Some(req.parent_id.as_str())
        };
        conn.execute(
            "INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,content_objects,answer_objects,
               anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready)
             VALUES(?1,?2,?3,?4,?5,?6,?7,'[]','[]',NULL,?8,'{}',?9,?9,?10,?11,?12,?12)",
            params![
                id,
                parent_opt,
                req.source_id,
                req.kind,
                req.title,
                content,
                answer,
                position,
                iso,
                folder_id,
                req.priority,
                study_ready,
            ],
        )
        .map_err(map_sql_err)?;

        if req.kind == "cloze" {
            let deck = req
                .review_deck_id
                .as_deref()
                .unwrap_or("review-deck:default");
            let state_json = format!(
                r#"{{"cardId":"{id}","stability":0,"difficulty":0,"state":0,"scheduleStatus":"new","dueAt":"{iso}","lastReviewAt":null,"reps":0,"lapses":0,"scheduledDays":0,"learningStep":0}}"#
            );
            conn.execute(
                "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id,folder_id,eligible,day_learning)
                 VALUES(?1,'fsrs','ts-fsrs/6.0.0:FSRS-6',?2,?3,1,0,?3,0,?4,?5,1,0)",
                params![id, state_json, now, deck, folder_id],
            )
            .map_err(map_sql_err)?;
        } else if req.kind == "topic" || req.kind == "material" {
            conn.execute(
                "INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,folder_id,eligible)
                 VALUES(?1,?2,0,0,NULL,1,0,?3,1)",
                params![id, now, folder_id],
            )
            .map_err(map_sql_err)?;
            if req.kind == "material" {
                let sys_folder = req
                    .system_folder_id
                    .as_deref()
                    .unwrap_or("system-folder:default");
                conn.execute(
                    "INSERT OR IGNORE INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at)
                     VALUES(?1,?2,NULL,?3,?4)",
                    params![id, sys_folder, position, now],
                )
                .map_err(map_sql_err)?;
            }
        }
        if content.contains("[[asset:") || answer.contains("[[asset:") {
            crate::assets::sync(conn, &id, content, answer, "[]", "[]")?;
        }
        fts_index_sync(conn, &id, false)?;
        Ok(())
    })();
    if own_tx {
        match &res {
            Ok(()) => conn.execute_batch("COMMIT").map_err(map_sql_err)?,
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    res?;
    card_get(conn, &id)?.ok_or_else(|| KnError::Internal("创建后无法读回卡片".to_string()))
}

pub fn browse_cards(conn: &Connection, req: &BrowseRequest) -> KnResult<BrowsePage> {
    let limit = i64::from(req.limit.unwrap_or(60).clamp(1, 300));
    let fetch_limit = limit + 1;
    let trimmed = req.query.trim();
    let scope = req.scope.as_deref().unwrap_or("all");
    let container = req.container_id.as_deref();
    let after_updated = req.after_updated_at.as_deref();
    let after_id = req.after_id.as_deref().unwrap_or("");

    let use_fts = trimmed.chars().count() >= 3 && !trimmed.contains('"');
    let fts_match = format!(r#""{}""#, trimmed.replace('"', "\"\""));
    let like_pat = format!("%{trimmed}%");

    let sql = if trimmed.is_empty() {
        "SELECT n.id, n.kind, n.title, n.folder_id, rc.review_deck_id, sc.folder_id,
           n.updated_at, n.created_at, n.priority, rc.stage, COALESCE(rc.due_at, rs.due_at)
         FROM nodes n
         LEFT JOIN review_cards rc ON rc.node_id=n.id
         LEFT JOIN reading_state rs ON rs.node_id=n.id
         LEFT JOIN system_cards sc ON sc.node_id=n.id
         WHERE n.deleted_at IS NULL AND n.kind<>'folder'
           AND (?1='all'
             OR (?1='review' AND n.kind='cloze' AND (?2 IS NULL OR rc.review_deck_id=?2))
             OR (?1='todo' AND (?2 IS NULL OR n.folder_id=?2))
             OR (?1='system' AND sc.node_id IS NOT NULL AND (?2 IS NULL OR sc.folder_id=?2)))
           AND (?3 IS NULL OR n.updated_at < ?3 OR (n.updated_at = ?3 AND n.id < ?4))
         ORDER BY n.updated_at DESC, n.id DESC LIMIT ?5"
    } else if use_fts {
        "SELECT n.id, n.kind, n.title, n.folder_id, rc.review_deck_id, sc.folder_id,
           n.updated_at, n.created_at, n.priority, rc.stage, COALESCE(rc.due_at, rs.due_at)
         FROM fts.nodes_substrings f
         JOIN nodes n ON n.rowid=f.rowid
         LEFT JOIN review_cards rc ON rc.node_id=n.id
         LEFT JOIN reading_state rs ON rs.node_id=n.id
         LEFT JOIN system_cards sc ON sc.node_id=n.id
         WHERE f.nodes_substrings MATCH ?6 AND n.deleted_at IS NULL AND n.kind<>'folder'
           AND (?1='all'
             OR (?1='review' AND n.kind='cloze' AND (?2 IS NULL OR rc.review_deck_id=?2))
             OR (?1='todo' AND (?2 IS NULL OR n.folder_id=?2))
             OR (?1='system' AND sc.node_id IS NOT NULL AND (?2 IS NULL OR sc.folder_id=?2)))
           AND (?3 IS NULL OR n.updated_at < ?3 OR (n.updated_at = ?3 AND n.id < ?4))
         ORDER BY n.updated_at DESC, n.id DESC LIMIT ?5"
    } else {
        "SELECT n.id, n.kind, n.title, n.folder_id, rc.review_deck_id, sc.folder_id,
           n.updated_at, n.created_at, n.priority, rc.stage, COALESCE(rc.due_at, rs.due_at)
         FROM nodes n
         LEFT JOIN review_cards rc ON rc.node_id=n.id
         LEFT JOIN reading_state rs ON rs.node_id=n.id
         LEFT JOIN system_cards sc ON sc.node_id=n.id
         WHERE (n.title LIKE ?6 OR n.content LIKE ?6 OR n.answer LIKE ?6)
           AND n.deleted_at IS NULL AND n.kind<>'folder'
           AND (?1='all'
             OR (?1='review' AND n.kind='cloze' AND (?2 IS NULL OR rc.review_deck_id=?2))
             OR (?1='todo' AND (?2 IS NULL OR n.folder_id=?2))
             OR (?1='system' AND sc.node_id IS NOT NULL AND (?2 IS NULL OR sc.folder_id=?2)))
           AND (?3 IS NULL OR n.updated_at < ?3 OR (n.updated_at = ?3 AND n.id < ?4))
         ORDER BY n.updated_at DESC, n.id DESC LIMIT ?5"
    };

    let mut stmt = conn.prepare(sql).map_err(map_sql_err)?;
    let mut raw_rows: Vec<BrowseCardRow> = if trimmed.is_empty() {
        stmt.query_map(
            params![scope, container, after_updated, after_id, fetch_limit],
            map_browse_row,
        )
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?
    } else if use_fts {
        stmt.query_map(
            params![
                scope,
                container,
                after_updated,
                after_id,
                fetch_limit,
                fts_match
            ],
            map_browse_row,
        )
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?
    } else {
        stmt.query_map(
            params![
                scope,
                container,
                after_updated,
                after_id,
                fetch_limit,
                like_pat
            ],
            map_browse_row,
        )
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?
    };

    let has_more = raw_rows.len() as i64 > limit;
    if has_more {
        raw_rows.truncate(limit as usize);
    }
    for item in &mut raw_rows {
        item.tags = load_node_tags(conn, &item.id)?;
    }
    let last = raw_rows.last();
    Ok(BrowsePage {
        next_updated_at: last.map(|i| i.updated_at.clone()),
        next_id: last.map(|i| i.id.clone()),
        has_more,
        items: raw_rows,
    })
}

fn map_browse_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BrowseCardRow> {
    Ok(BrowseCardRow {
        id: r.get(0)?,
        kind: r.get(1)?,
        title: r.get(2)?,
        folder_id: r.get(3)?,
        review_deck_id: r.get(4)?,
        system_folder_id: r.get(5)?,
        updated_at: r.get(6)?,
        created_at: r.get(7)?,
        priority: r.get(8)?,
        stage: r.get(9)?,
        due_at: r.get(10)?,
        tags: Vec::new(),
    })
}

pub(super) fn replace_tags(conn: &Connection, id: &str, tags: &[String]) -> KnResult<()> {
    conn.execute("DELETE FROM node_tags WHERE node_id=?1", params![id])
        .map_err(map_sql_err)?;
    for tag in tags {
        let clean = tag.trim();
        if !clean.is_empty() {
            conn.execute(
                "INSERT OR IGNORE INTO node_tags(node_id, tag) VALUES(?1, ?2)",
                params![id, clean],
            )
            .map_err(map_sql_err)?;
        }
    }
    Ok(())
}
