//! 独立 FTS5 trigram 索引维护与超长正文延迟队列（逐行对齐桌面 fts-sync.ts）。
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension};

use crate::connection::map_sql_err;

pub const FTS_DEFER_THRESHOLD: usize = 1_000_000;

pub fn fts_index_sync(conn: &Connection, node_id: &str, defer_body: bool) -> KnResult<()> {
    let row: Option<(i64, String, String, String, String)> = conn
        .query_row(
            "SELECT rowid, id, COALESCE(title,''), COALESCE(content,''), COALESCE(answer,'') FROM nodes WHERE id=?1",
            params![node_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some((rowid, id, title, content, answer)) = row else {
        return Ok(());
    };
    conn.execute(
        "DELETE FROM fts.nodes_substrings WHERE rowid=?1",
        params![rowid],
    )
    .map_err(map_sql_err)?;
    let defer =
        defer_body || content.chars().count() + answer.chars().count() > FTS_DEFER_THRESHOLD;
    if defer && (!content.is_empty() || !answer.is_empty()) {
        conn.execute(
            "INSERT INTO fts.nodes_substrings(rowid,title,content,answer,id) VALUES(?1,?2,'','',?3)",
            params![rowid, title, id],
        )
        .map_err(map_sql_err)?;
        conn.execute(
            "INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(?1)",
            params![id],
        )
        .map_err(map_sql_err)?;
        return Ok(());
    }
    conn.execute("DELETE FROM fts_unindexed WHERE node_id=?1", params![id])
        .map_err(map_sql_err)?;
    conn.execute(
        "INSERT INTO fts.nodes_substrings(rowid,title,content,answer,id) VALUES(?1,?2,?3,?4,?5)",
        params![rowid, title, content, answer, id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub fn fts_index_delete(conn: &Connection, node_id: &str) -> KnResult<()> {
    let rowid: Option<i64> = conn
        .query_row(
            "SELECT rowid FROM nodes WHERE id=?1",
            params![node_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if let Some(rid) = rowid {
        conn.execute(
            "DELETE FROM fts.nodes_substrings WHERE rowid=?1",
            params![rid],
        )
        .map_err(map_sql_err)?;
    }
    conn.execute(
        "DELETE FROM fts_unindexed WHERE node_id=?1",
        params![node_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub fn flush_fts_dirty(conn: &Connection, limit: Option<u32>) -> KnResult<usize> {
    let has_pending: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM fts_unindexed LIMIT 1)",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if !has_pending {
        return Ok(0);
    }
    let own_tx = conn.is_autocommit();
    if own_tx {
        conn.execute_batch("BEGIN IMMEDIATE").map_err(map_sql_err)?;
    }
    let res = (|| -> KnResult<usize> {
        if let Some(lim) = limit.filter(|&l| l > 0) {
            let mut stmt = conn
                .prepare("SELECT node_id FROM fts_unindexed LIMIT ?1")
                .map_err(map_sql_err)?;
            let ids: Vec<String> = stmt
                .query_map(params![lim], |r| r.get(0))
                .map_err(map_sql_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(map_sql_err)?;
            if ids.is_empty() {
                return Ok(0);
            }
            let ids_json = serde_json::to_string(&ids)
                .map_err(|e| kn_kernel::KnError::Serialization(e.to_string()))?;
            conn.execute(
                "DELETE FROM fts.nodes_substrings WHERE rowid IN(SELECT n.rowid FROM nodes n WHERE n.id IN(SELECT value FROM json_each(?1)))",
                params![ids_json],
            )
            .map_err(map_sql_err)?;
            conn.execute(
                "INSERT INTO fts.nodes_substrings(rowid,title,content,answer,id) \
                 SELECT n.rowid,n.title,n.content,n.answer,n.id FROM nodes n WHERE n.id IN(SELECT value FROM json_each(?1))",
                params![ids_json],
            )
            .map_err(map_sql_err)?;
            conn.execute(
                "DELETE FROM fts_unindexed WHERE node_id IN(SELECT value FROM json_each(?1))",
                params![ids_json],
            )
            .map_err(map_sql_err)?;
            return Ok(ids.len());
        }
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM fts_unindexed", [], |r| r.get(0))
            .map_err(map_sql_err)?;
        if count <= 0 {
            return Ok(0);
        }
        conn.execute_batch(
            "DELETE FROM fts.nodes_substrings WHERE rowid IN(SELECT n.rowid FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id);
             INSERT INTO fts.nodes_substrings(rowid,title,content,answer,id)
               SELECT n.rowid,n.title,n.content,n.answer,n.id FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id;
             DELETE FROM fts_unindexed;",
        )
        .map_err(map_sql_err)?;
        Ok(count as usize)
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
