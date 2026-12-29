//! Schema 48 学习队列、原子评分/撤销事务、FSRS-6 流式训练游标与批量重排。
use kn_kernel::{
    KnResult, RescheduleItemUpdate, ReviewGradeCommitRequest, TodoGradeCommitRequest,
    TrainingLogCursorPage, TrainingLogCursorRow, UndoReviewGradeRequest, UndoTodoGradeRequest,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::connection::map_sql_err;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQueueHeadItem {
    pub node_id: String,
    pub review_deck_id: String,
    pub stage: i64,
    pub due_at: i64,
    pub state_json: String,
    pub algorithm_version: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoQueueHeadItem {
    pub node_id: String,
    pub folder_id: Option<String>,
    pub due_at: i64,
    pub interval_ms: i64,
    pub reps: i64,
    pub priority: Option<i64>,
    pub kind: String,
    pub title: String,
}

pub fn review_queue_head(
    conn: &Connection,
    deck_id: Option<&str>,
    now_ms: i64,
    limit: u32,
) -> KnResult<Vec<ReviewQueueHeadItem>> {
    let lim = i64::from(limit.clamp(1, 200));
    let mut stmt = conn
        .prepare(
            "SELECT rc.node_id, rc.review_deck_id, rc.stage, rc.due_at, rc.state, rc.algorithm_version, n.title
             FROM review_cards rc JOIN nodes n ON n.id=rc.node_id
             WHERE rc.enabled=1 AND rc.eligible=1 AND rc.due_at<=?1 AND COALESCE(rc.buried_until,0)<=?1
               AND n.deleted_at IS NULL
               AND (?2 IS NULL OR rc.review_deck_id=?2)
             ORDER BY rc.due_at, rc.node_id LIMIT ?3",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![now_ms, deck_id, lim], |r| {
            Ok(ReviewQueueHeadItem {
                node_id: r.get(0)?,
                review_deck_id: r.get(1)?,
                stage: r.get(2)?,
                due_at: r.get(3)?,
                state_json: r.get(4)?,
                algorithm_version: r.get(5)?,
                title: r.get(6)?,
            })
        })
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

pub fn todo_queue_head(
    conn: &Connection,
    folder_id: Option<&str>,
    now_ms: i64,
    limit: u32,
) -> KnResult<Vec<TodoQueueHeadItem>> {
    let lim = i64::from(limit.clamp(1, 200));
    let mut stmt = conn
        .prepare(
            "SELECT rs.node_id, rs.folder_id, rs.due_at, rs.interval_ms, rs.reps, n.priority, n.kind, n.title
             FROM reading_state rs JOIN nodes n ON n.id=rs.node_id
             WHERE rs.enabled=1 AND rs.eligible=1 AND rs.due_at<=?1 AND COALESCE(rs.buried_until,0)<=?1
               AND n.deleted_at IS NULL
               AND (?2 IS NULL OR rs.folder_id=?2)
             ORDER BY COALESCE(n.priority, 5) ASC, rs.due_at ASC, rs.node_id ASC LIMIT ?3",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![now_ms, folder_id, lim], |r| {
            Ok(TodoQueueHeadItem {
                node_id: r.get(0)?,
                folder_id: r.get(1)?,
                due_at: r.get(2)?,
                interval_ms: r.get(3)?,
                reps: r.get(4)?,
                priority: r.get(5)?,
                kind: r.get(6)?,
                title: r.get(7)?,
            })
        })
        .map_err(map_sql_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)
}

pub fn commit_review_grade(conn: &Connection, req: &ReviewGradeCommitRequest) -> KnResult<()> {
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<()> {
        conn.execute(
            "UPDATE review_cards SET state=?1, due_at=?2, stage=?3, day_learning=?4, algorithm_version=?5,
               updated_at=?6, revision=revision+1 WHERE node_id=?7",
            params![
                req.after_state,
                req.next_due_at,
                req.next_stage,
                req.day_learning,
                req.algorithm_version,
                req.reviewed_at,
                req.node_id,
            ],
        )
        .map_err(map_sql_err)?;
        conn.execute(
            "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                req.event_id,
                req.node_id,
                req.reviewed_at,
                req.rating,
                req.algorithm_version,
                req.before_state,
                req.after_state,
                req.details,
            ],
        )
        .map_err(map_sql_err)?;
        if let Some(session_id) = &req.session_id {
            conn.execute(
                "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
                 VALUES(?1,?2,?3,'fsrs',?4,?5,?6)",
                params![
                    req.event_id,
                    session_id,
                    req.node_id,
                    req.reviewed_at,
                    req.before_state,
                    req.after_state,
                ],
            )
            .map_err(map_sql_err)?;
        }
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
    res
}

pub fn undo_review_grade(conn: &Connection, req: &UndoReviewGradeRequest) -> KnResult<bool> {
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<bool> {
        let changed = conn
            .execute(
                "UPDATE hist.review_log SET undone_at=?1 WHERE event_id=?2 AND undone_at IS NULL",
                params![req.undone_at, req.event_id],
            )
            .map_err(map_sql_err)?;
        if changed == 0 {
            return Ok(false);
        }
        conn.execute(
            "UPDATE hist.study_operations SET undone_at=?1 WHERE event_id=?2 AND undone_at IS NULL",
            params![req.undone_at, req.event_id],
        )
        .map_err(map_sql_err)?;
        conn.execute(
            "UPDATE review_cards SET state=?1, due_at=?2, stage=?3, day_learning=?4, updated_at=?5, revision=revision+1 WHERE node_id=?6",
            params![
                req.restore_state,
                req.restore_due_at,
                req.restore_stage,
                req.restore_day_learning,
                req.undone_at,
                req.node_id
            ],
        )
        .map_err(map_sql_err)?;
        Ok(true)
    })();
    if own_tx {
        match &res {
            Ok(_) => conn.execute_batch("COMMIT").map_err(map_sql_err)?,
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    res
}

pub fn commit_todo_grade(conn: &Connection, req: &TodoGradeCommitRequest) -> KnResult<()> {
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<()> {
        conn.execute(
            "UPDATE reading_state SET due_at=?1, interval_ms=?2, reps=?3, last_read_at=?4, enabled=?5, revision=revision+1 WHERE node_id=?6",
            params![
                req.next_due_at,
                req.next_interval_ms,
                req.next_reps,
                req.reviewed_at,
                req.enabled,
                req.node_id
            ],
        )
        .map_err(map_sql_err)?;
        conn.execute(
            "INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                req.event_id,
                req.node_id,
                req.reviewed_at,
                req.action,
                req.before_state,
                req.after_state
            ],
        )
        .map_err(map_sql_err)?;
        if let Some(session_id) = &req.session_id {
            conn.execute(
                "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
                 VALUES(?1,?2,?3,'reading',?4,?5,?6)",
                params![
                    req.event_id,
                    session_id,
                    req.node_id,
                    req.reviewed_at,
                    req.before_state,
                    req.after_state
                ],
            )
            .map_err(map_sql_err)?;
        }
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
    res
}

pub fn undo_todo_grade(conn: &Connection, req: &UndoTodoGradeRequest) -> KnResult<bool> {
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<bool> {
        let changed = conn
            .execute(
                "UPDATE hist.reading_log SET undone_at=?1 WHERE event_id=?2 AND undone_at IS NULL",
                params![req.undone_at, req.event_id],
            )
            .map_err(map_sql_err)?;
        if changed == 0 {
            return Ok(false);
        }
        conn.execute(
            "UPDATE hist.study_operations SET undone_at=?1 WHERE event_id=?2 AND undone_at IS NULL",
            params![req.undone_at, req.event_id],
        )
        .map_err(map_sql_err)?;
        conn.execute(
            "UPDATE reading_state SET due_at=?1, interval_ms=?2, reps=?3, enabled=?4, revision=revision+1 WHERE node_id=?5",
            params![
                req.restore_due_at,
                req.restore_interval_ms,
                req.restore_reps,
                req.restore_enabled,
                req.node_id
            ],
        )
        .map_err(map_sql_err)?;
        Ok(true)
    })();
    if own_tx {
        match &res {
            Ok(_) => conn.execute_batch("COMMIT").map_err(map_sql_err)?,
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    res
}

pub fn fsrs6_training_cursor(
    conn: &Connection,
    deck_id: Option<&str>,
    since_ms: i64,
    after_rowid: i64,
    limit: u32,
) -> KnResult<TrainingLogCursorPage> {
    let lim = i64::from(limit.clamp(1, 5000));
    let fetch_lim = lim + 1;
    let mut stmt = conn
        .prepare(
            "SELECT l.rowid, l.event_id, l.node_id, l.reviewed_at, l.rating, l.before_state, l.after_state, l.details
             FROM hist.review_log l
             JOIN review_cards rc ON rc.node_id=l.node_id
             JOIN nodes n ON n.id=l.node_id
             WHERE l.undone_at IS NULL AND n.deleted_at IS NULL
               AND l.reviewed_at>=?1 AND l.rowid>?2
               AND (?3 IS NULL OR rc.review_deck_id=?3)
             ORDER BY l.rowid ASC LIMIT ?4",
        )
        .map_err(map_sql_err)?;
    let mut rows: Vec<TrainingLogCursorRow> = stmt
        .query_map(params![since_ms, after_rowid, deck_id, fetch_lim], |r| {
            Ok(TrainingLogCursorRow {
                rowid: r.get(0)?,
                event_id: r.get(1)?,
                node_id: r.get(2)?,
                reviewed_at: r.get(3)?,
                rating: r.get(4)?,
                before_state: r.get(5)?,
                after_state: r.get(6)?,
                details: r.get(7)?,
            })
        })
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    let has_more = rows.len() as i64 > lim;
    if has_more {
        rows.truncate(lim as usize);
    }
    let next_rowid = rows.last().map(|r| r.rowid);
    Ok(TrainingLogCursorPage {
        rows,
        has_more,
        next_rowid,
    })
}

pub fn fsrs6_reschedule_batch(
    conn: &Connection,
    updates: &[RescheduleItemUpdate],
) -> KnResult<usize> {
    if updates.is_empty() {
        return Ok(0);
    }
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<usize> {
        let mut stmt = conn
            .prepare_cached(
                "UPDATE review_cards SET state=?1, due_at=?2, stage=?3, day_learning=?4, updated_at=?5, revision=revision+1 WHERE node_id=?6",
            )
            .map_err(map_sql_err)?;
        let mut total = 0_usize;
        for u in updates {
            total += stmt
                .execute(params![
                    u.state_json,
                    u.due_at,
                    u.stage,
                    u.day_learning,
                    u.updated_at,
                    u.node_id
                ])
                .map_err(map_sql_err)?;
        }
        Ok(total)
    })();
    if own_tx {
        match &res {
            Ok(_) => conn.execute_batch("COMMIT").map_err(map_sql_err)?,
            Err(_) => {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    res
}
