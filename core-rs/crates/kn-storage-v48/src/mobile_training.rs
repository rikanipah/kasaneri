use super::{map_sql_err, Connection, KnError, KnResult, Value};
use rusqlite::params;
use serde_json::json;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    deck_id: Option<String>,
    since_ms: i64,
    after_rowid: Option<i64>,
    #[serde(default)]
    latest: bool,
    cursor: Option<LatestCursor>,
    limit: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LatestCursor {
    time: i64,
    node_id: String,
    rowid: i64,
}

// 对齐 analytics-sql.ts trainingHistory。以日志为外循环，避免按牌组重排整段历史。
macro_rules! training_sql {
    ($index:literal, $seek:literal, $order:literal) => {
        concat!("WITH RECURSIVE subtree(id) AS (
    SELECT id FROM review_decks WHERE id=?3 AND deleted_at IS NULL
    UNION SELECT c.id FROM review_decks c JOIN subtree s ON c.parent_id=s.id WHERE c.deleted_at IS NULL
)
SELECT l.rowid,l.event_id,l.node_id,l.reviewed_at,l.rating,l.algorithm_version,l.before_state,l.details
FROM hist.review_log l ", $index, "
CROSS JOIN nodes n ON n.id=l.node_id
CROSS JOIN review_cards r ON r.node_id=n.id
CROSS JOIN review_decks d ON d.id=r.review_deck_id
WHERE ", $seek, " AND l.reviewed_at>=?2 AND l.undone_at IS NULL
  AND (?3 IS NULL OR r.review_deck_id IN (SELECT id FROM subtree))
  AND n.kind='cloze' AND n.deleted_at IS NULL AND d.deleted_at IS NULL
  AND n.id<>'' AND l.event_id<>'' AND typeof(l.reviewed_at)='integer'
  AND l.reviewed_at BETWEEN 1 AND 253402207200000 AND l.rating IN (1,2,3,4)
  AND (l.algorithm_version IN ('FSRS-6','anki:historical') OR l.algorithm_version LIKE 'ts-fsrs/%:FSRS-6')
  AND CASE WHEN json_valid(l.details) AND json_valid(l.before_state) THEN
    json_type(l.details)='object' AND json_type(l.before_state) IN ('object','null')
    AND coalesce(json_extract(l.details,'$.shortTermRepeat'),0)=0
    AND coalesce(json_extract(l.details,'$.anki.type'),-1) NOT IN (4,5,'4','5')
    AND NOT (coalesce(json_extract(l.details,'$.anki.type'),-1) IN (3,'3')
      AND coalesce(json_extract(l.details,'$.anki.factor'),-1) IN (0,'0'))
    AND (json_type(l.before_state,'$.state') IS NULL
      OR json_extract(l.before_state,'$.state') IN (0,1,2,3,'New','Learning','Review','Relearning'))
    ELSE 0 END
ORDER BY ", $order, " LIMIT ?4")
    };
}

const SQL: &str = training_sql!("NOT INDEXED", "l.rowid>?1", "l.rowid ASC");
// review_log_time 的隐式末列为 rowid，反向扫描即可稳定跨过同卡同毫秒的评价。
const LATEST_SQL: &str = training_sql!(
    "INDEXED BY review_log_time",
    "(l.reviewed_at,l.node_id,l.rowid)<(?1,?5,?6)",
    "l.reviewed_at DESC,l.node_id DESC,l.rowid DESC"
);

pub(super) fn cursor(db: &Connection, args: Value) -> KnResult<Value> {
    let req: Request =
        serde_json::from_value(args).map_err(|e| KnError::InvalidInput(e.to_string()))?;
    let limit = req.limit.clamp(1, 5000);
    let sql = if req.latest { LATEST_SQL } else { SQL };
    let mut stmt = db.prepare_cached(sql).map_err(map_sql_err)?;
    let mut result = if req.latest {
        // 首屏上界严格大于所有合格时间，后续页按上一页最后一行排他续读。
        let (time, node, rowid) = req
            .cursor
            .as_ref()
            .map_or((i64::MAX, "", 0), |c| (c.time, c.node_id.as_str(), c.rowid));
        stmt.query(params![
            time,
            req.since_ms,
            req.deck_id,
            limit + 1,
            node,
            rowid
        ])
    } else {
        let after = req
            .after_rowid
            .filter(|v| *v >= 0)
            .ok_or_else(|| KnError::InvalidInput("afterRowid 必须非负".into()))?;
        stmt.query(params![after, req.since_ms, req.deck_id, limit + 1])
    }
    .map_err(map_sql_err)?;
    let mut rows = Vec::new();
    let mut next = None;
    let mut more = false;
    while let Some(row) = result.next().map_err(map_sql_err)? {
        if rows.len() == limit as usize {
            more = true;
            break;
        }
        next = Some(row.get::<_, i64>(0).map_err(map_sql_err)?);
        let text = |i: usize| row.get::<_, String>(i).map_err(map_sql_err);
        rows.push(json!({
            "event_id":text(1)?, "node_id":text(2)?,
            "reviewed_at":row.get::<_,i64>(3).map_err(map_sql_err)?,
            "rating":row.get::<_,i64>(4).map_err(map_sql_err)?,
            "algorithm_version":text(5)?, "before_state":text(6)?, "details":text(7)?
        }));
    }
    let mut page = if req.latest {
        let cursor = rows
            .last()
            .filter(|_| more)
            .map(|last| json!({"time":last["reviewed_at"],"nodeId":last["node_id"],"rowid":next}));
        json!({"nextCursor":cursor,"hasMore":more})
    } else {
        json!({"nextRowid":next,"hasMore":more})
    };
    page["rows"] = Value::Array(rows);
    Ok(page)
}

#[cfg(test)]
#[path = "mobile_training_tests.rs"]
mod tests;
