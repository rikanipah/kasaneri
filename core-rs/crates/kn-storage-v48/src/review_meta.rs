use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub(super) fn choices(db: &Connection, a: &Value) -> KnResult<Value> {
    let id = a["id"].as_str().unwrap_or_default();
    let mut stmt=db.prepare_cached("SELECT n.id,n.title,n.revision,r.revision FROM card_dependency_overrides o
 JOIN nodes n ON n.id=o.prerequisite_id JOIN review_cards r ON r.node_id=n.id
 WHERE o.dependent_id=?1 AND o.mode='require' AND n.deleted_at IS NULL AND n.kind='cloze' AND r.enabled=1 AND r.stage=2
 AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold') ORDER BY n.position,n.id").map_err(map_sql_err)?;
    let rows=stmt.query_map([id],|r|Ok(json!({"id":r.get::<_,String>(0)?,"title":r.get::<_,String>(1)?,"revision":r.get::<_,i64>(2)?,"reviewRevision":r.get::<_,i64>(3)?}))).map_err(map_sql_err)?.collect::<Result<Vec<_>,_>>().map_err(map_sql_err)?;
    Ok(json!({"items":rows}))
}
pub(super) fn loads(db: &Connection, a: &Value) -> KnResult<Value> {
    let id = a["nodeId"].as_str().unwrap_or_default();
    let from = a["fromMs"]
        .as_i64()
        .ok_or_else(|| KnError::InvalidInput("无效起点".into()))?;
    let to = a["toMs"]
        .as_i64()
        .ok_or_else(|| KnError::InvalidInput("无效终点".into()))?;
    let mut stmt=db.prepare_cached("SELECT review_deck_id,due_at,count(*) FROM review_cards WHERE enabled=1 AND eligible=1 AND stage=2 AND due_at>=?1 AND due_at<?2 GROUP BY review_deck_id,due_at").map_err(map_sql_err)?;
    let counts=stmt.query_map([from,to],|r|Ok(json!({"deckId":r.get::<_,String>(0)?,"dueAt":r.get::<_,i64>(1)?,"count":r.get::<_,i64>(2)?}))).map_err(map_sql_err)?.collect::<Result<Vec<_>,_>>().map_err(map_sql_err)?;
    let mut stmt=db.prepare_cached("WITH peers(id) AS (
 SELECT child_id FROM card_relations WHERE parent_id=?1 UNION SELECT parent_id FROM card_relations WHERE child_id=?1
 UNION SELECT prerequisite_id FROM card_dependency_overrides WHERE dependent_id=?1 AND mode='require'
 UNION SELECT dependent_id FROM card_dependency_overrides WHERE prerequisite_id=?1 AND mode='require'
 UNION SELECT parent_id FROM nodes WHERE id=?1 UNION SELECT id FROM nodes WHERE parent_id=?1)
 SELECT due_at FROM review_cards WHERE node_id IN peers AND enabled=1 AND eligible=1 AND stage=2 AND due_at>=?2 AND due_at<?3").map_err(map_sql_err)?;
    let due = stmt
        .query_map(params![id, from, to], |r| r.get::<_, i64>(0))
        .map_err(map_sql_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sql_err)?;
    Ok(json!({"counts":counts,"relatedDueAts":due}))
}

/// 仅按勾选 ID 一次取出评分所需状态，避免逐卡跨桥及传送正文。
pub(super) fn selected(db: &Connection, a: &Value) -> KnResult<Value> {
    let id = a["id"]
        .as_str()
        .ok_or_else(|| KnError::InvalidInput("缺少父卡".into()))?;
    let ids = a["ids"]
        .as_array()
        .ok_or_else(|| KnError::InvalidInput("缺少先修子卡".into()))?;
    let mut stmt=db.prepare_cached("SELECT json_object('id',n.id,'kind',n.kind,'revision',n.revision,'folderId',n.folder_id,
 'deckId',r.review_deck_id,'reviewRevision',r.revision,'reviewDueAt',r.due_at,'stage',r.stage,
 'reviewEnabled',r.enabled,'reviewState',json(r.state),'reviewBuriedUntil',r.buried_until,
 'readingEnabled',s.enabled,'readingDueAt',s.due_at,'readingLastAt',s.last_read_at,
 'readingIntervalMs',s.interval_ms,'readingReps',s.reps,'readingBuriedUntil',s.buried_until,
 'readingOrigin',json((SELECT value FROM settings WHERE key='todoOrigin:'||n.id)),
 'tags',(SELECT json_group_array(tag) FROM node_tags WHERE node_id=n.id))
 FROM json_each(?2) j JOIN card_dependency_overrides o ON o.prerequisite_id=j.value AND o.dependent_id=?1
 JOIN nodes n ON n.id=j.value JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id
 WHERE o.mode='require' AND n.deleted_at IS NULL AND n.kind='cloze' AND r.enabled=1 AND r.stage=2
 AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold')").map_err(map_sql_err)?;
    let raw = stmt
        .query_map(params![id, a["ids"].to_string()], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    let mut out = serde_json::Map::new();
    for item in raw {
        let card: Value = serde_json::from_str(&item.map_err(map_sql_err)?)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        let key = card["id"].as_str().unwrap_or_default().to_string();
        out.insert(key, card);
    }
    if out.len() != ids.len() {
        return Err(KnError::InvalidInput("先修子卡已改变".into()));
    }
    Ok(Value::Object(out))
}
