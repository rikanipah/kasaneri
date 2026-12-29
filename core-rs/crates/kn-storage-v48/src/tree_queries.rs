//! 亿级 O(log N) 容器大纲与游标分页树查询（直接面向 Schema 48 真相表）。
use kn_kernel::{
    KnResult, StorageInfo, TreeChildRow, TreeChildrenPage, TreeChildrenRequest, TreeContainerRow,
    ZoneKind,
};
use rusqlite::{params, Connection};

use crate::connection::{map_sql_err, read_user_version, LibraryConn};

const DAY_MS: i64 = 86_400_000;

pub fn storage_info(conn: &Connection) -> KnResult<StorageInfo> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE deleted_at IS NULL",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    let schema_version = read_user_version(conn)?;
    let fts_unindexed: i64 = conn
        .query_row("SELECT COUNT(*) FROM fts_unindexed", [], |r| r.get(0))
        .unwrap_or(0);
    let review_cards: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM review_cards WHERE enabled=1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let reading_cards: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM reading_state WHERE enabled=1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let review_logs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM hist.review_log WHERE undone_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let reading_logs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM hist.reading_log WHERE undone_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    Ok(StorageInfo {
        count,
        schema_version,
        sqlite_version: LibraryConn::sqlite_version(),
        fts_unindexed,
        review_cards,
        reading_cards,
        review_logs,
        reading_logs,
    })
}

pub fn tree_outline(
    conn: &Connection,
    zone: ZoneKind,
    now_ms: i64,
) -> KnResult<Vec<TreeContainerRow>> {
    let today_day = now_ms / DAY_MS;
    match zone {
        ZoneKind::Todo => {
            let mut stmt = conn
                .prepare(
                    "SELECT n.id, n.parent_id, n.title, n.position,
                       COALESCE((SELECT SUM(t.total) FROM node_kind_totals t WHERE t.folder_id=n.id), 0),
                       COALESCE((SELECT SUM(d.total) FROM reading_due_day_totals d WHERE d.folder_id=n.id AND d.due_day<=?1), 0)
                     FROM nodes n WHERE n.kind='folder' AND n.deleted_at IS NULL
                     ORDER BY n.position, n.id",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![today_day], |r| {
                    Ok(TreeContainerRow {
                        id: r.get(0)?,
                        parent_id: r.get(1)?,
                        title: r.get(2)?,
                        position: r.get(3)?,
                        total_cards: r.get(4)?,
                        due_cards: r.get(5)?,
                    })
                })
                .map_err(map_sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
        }
        ZoneKind::Review => {
            let mut stmt = conn
                .prepare(
                    "SELECT d.id, d.parent_id, d.title, d.position,
                       COALESCE((SELECT t.total FROM review_deck_totals t WHERE t.review_deck_id=d.id), 0),
                       COALESCE((SELECT SUM(r.total) FROM review_due_day_totals r WHERE r.review_deck_id=d.id AND r.due_day<=?1), 0)
                     FROM review_decks d WHERE d.deleted_at IS NULL
                     ORDER BY d.position, d.id",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![today_day], |r| {
                    Ok(TreeContainerRow {
                        id: r.get(0)?,
                        parent_id: r.get(1)?,
                        title: r.get(2)?,
                        position: r.get(3)?,
                        total_cards: r.get(4)?,
                        due_cards: r.get(5)?,
                    })
                })
                .map_err(map_sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
        }
        ZoneKind::System => {
            let mut stmt = conn
                .prepare(
                    "SELECT f.id, f.parent_id, f.title, f.position,
                       (SELECT COUNT(*) FROM system_cards sc JOIN nodes n ON n.id=sc.node_id WHERE sc.folder_id=f.id AND n.deleted_at IS NULL),
                       0
                     FROM system_folders f WHERE f.deleted_at IS NULL
                     ORDER BY f.position, f.id",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(TreeContainerRow {
                        id: r.get(0)?,
                        parent_id: r.get(1)?,
                        title: r.get(2)?,
                        position: r.get(3)?,
                        total_cards: r.get(4)?,
                        due_cards: r.get(5)?,
                    })
                })
                .map_err(map_sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
        }
    }
}

pub fn tree_children(conn: &Connection, req: &TreeChildrenRequest) -> KnResult<TreeChildrenPage> {
    let limit = i64::from(req.limit.unwrap_or(100).clamp(1, 500));
    let fetch_limit = limit + 1;
    let after_pos = req.after_position;
    let after_id = req.after_id.as_deref().unwrap_or("");
    let mut items: Vec<TreeChildRow> = match req.zone {
        ZoneKind::Todo => {
            let parent = req.parent_id.as_deref().or(req.container_id.as_deref());
            let mut stmt = conn
                .prepare(
                    "SELECT n.id, n.parent_id, n.folder_id, n.kind, n.title, n.position, n.priority,
                       EXISTS(SELECT 1 FROM nodes c WHERE c.parent_id=n.id AND c.deleted_at IS NULL),
                       n.updated_at, rs.due_at, NULL
                     FROM nodes n LEFT JOIN reading_state rs ON rs.node_id=n.id
                     WHERE n.parent_id IS ?1 AND n.deleted_at IS NULL
                       AND (?2 IS NULL OR n.position > ?2 OR (n.position = ?2 AND n.id > ?3))
                     ORDER BY n.position, n.id LIMIT ?4",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![parent, after_pos, after_id, fetch_limit], |r| {
                    Ok(TreeChildRow {
                        id: r.get(0)?,
                        parent_id: r.get(1)?,
                        folder_id: r.get(2)?,
                        kind: r.get(3)?,
                        title: r.get(4)?,
                        position: r.get(5)?,
                        priority: r.get(6)?,
                        has_children: r.get::<_, i64>(7)? != 0,
                        updated_at: r.get(8)?,
                        due_at: r.get(9)?,
                        stage: r.get(10)?,
                    })
                })
                .map_err(map_sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)?
        }
        ZoneKind::Review => {
            let deck = req.container_id.as_deref().unwrap_or("review-deck:default");
            let mut stmt = conn
                .prepare(
                    "SELECT n.id, n.parent_id, n.folder_id, n.kind, n.title, n.position, n.priority,
                       0, n.updated_at, rc.due_at, rc.stage
                     FROM review_cards rc JOIN nodes n ON n.id=rc.node_id
                     WHERE rc.review_deck_id=?1 AND n.deleted_at IS NULL
                       AND (?2 IS NULL OR n.position > ?2 OR (n.position = ?2 AND n.id > ?3))
                     ORDER BY n.position, n.id LIMIT ?4",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![deck, after_pos, after_id, fetch_limit], |r| {
                    Ok(TreeChildRow {
                        id: r.get(0)?,
                        parent_id: r.get(1)?,
                        folder_id: r.get(2)?,
                        kind: r.get(3)?,
                        title: r.get(4)?,
                        position: r.get(5)?,
                        priority: r.get(6)?,
                        has_children: false,
                        updated_at: r.get(8)?,
                        due_at: r.get(9)?,
                        stage: r.get(10)?,
                    })
                })
                .map_err(map_sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)?
        }
        ZoneKind::System => {
            let folder = req
                .container_id
                .as_deref()
                .unwrap_or("system-folder:default");
            let parent_card = req.parent_id.as_deref();
            let mut stmt = conn
                .prepare(
                    "SELECT n.id, sc.parent_card_id, sc.folder_id, n.kind, n.title, sc.position, n.priority,
                       EXISTS(SELECT 1 FROM system_cards c WHERE c.parent_card_id=n.id),
                       n.updated_at, NULL, NULL
                     FROM system_cards sc JOIN nodes n ON n.id=sc.node_id
                     WHERE sc.folder_id=?1 AND sc.parent_card_id IS ?2 AND n.deleted_at IS NULL
                       AND (?3 IS NULL OR sc.position > ?3 OR (sc.position = ?3 AND n.id > ?4))
                     ORDER BY sc.position, n.id LIMIT ?5",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(
                    params![folder, parent_card, after_pos, after_id, fetch_limit],
                    |r| {
                        Ok(TreeChildRow {
                            id: r.get(0)?,
                            parent_id: r.get(1)?,
                            folder_id: r.get(2)?,
                            kind: r.get(3)?,
                            title: r.get(4)?,
                            position: r.get(5)?,
                            priority: r.get(6)?,
                            has_children: r.get::<_, i64>(7)? != 0,
                            updated_at: r.get(8)?,
                            due_at: r.get(9)?,
                            stage: r.get(10)?,
                        })
                    },
                )
                .map_err(map_sql_err)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)?
        }
    };

    let has_more = items.len() as i64 > limit;
    if has_more {
        items.truncate(limit as usize);
    }
    let last = items.last();
    Ok(TreeChildrenPage {
        next_position: last.map(|i| i.position),
        next_title: last.map(|i| i.title.clone()),
        next_id: last.map(|i| i.id.clone()),
        has_more,
        items,
    })
}
