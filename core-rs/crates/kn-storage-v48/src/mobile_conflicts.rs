//! 挂载库只读冲突索引。只取待决版本，不跨桥导出整库或设备凭据。
use crate::connection::map_sql_err;
use crate::mobile_setting_sync::{is_sync_key, sync_conflicts};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) fn invalid() -> KnError {
    KnError::InvalidInput("冲突数据无效，请重新同步。".into())
}

// 和桌面 inspectVersionGraph 一样，只保留未被任何后继引用的头；缺父的图等待补齐。
const HEADS: &str = "WITH versions AS (
 SELECT v.node_id,v.version_id,v.parents FROM sync_content_pending p
 JOIN sync_content_versions v ON v.node_id=p.node_id
), edges AS (SELECT v.node_id,j.value AS parent FROM versions v,json_each(v.parents) j),
missing AS (SELECT e.node_id FROM edges e LEFT JOIN versions v ON e.node_id=v.node_id AND v.version_id=e.parent WHERE v.version_id IS NULL),
heads AS (SELECT v.node_id,v.version_id FROM versions v
 LEFT JOIN edges e ON e.node_id=v.node_id AND e.parent=v.version_id
 WHERE e.parent IS NULL AND NOT EXISTS (SELECT 1 FROM missing m WHERE m.node_id=v.node_id))
 SELECT node_id,json_group_array(version_id) FROM heads GROUP BY node_id HAVING count(*)>1 ORDER BY node_id";
const SCHEDULE: &str = "SELECT key,json_extract(value,'$.detail.nodeId') FROM settings
 WHERE key GLOB 'syncConflictRecord:*' AND json_extract(value,'$.archived')=0 ORDER BY key";
const GLOBAL: &str =
    "SELECT json_extract(value,'$.key') FROM settings WHERE key GLOB 'settingsSyncConflict:*'";

pub(super) fn pending_cards(db: &Connection) -> KnResult<Vec<(String, String)>> {
    let mut stmt = db.prepare(HEADS).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(map_sql_err)?;
    rows.collect::<rusqlite::Result<_>>().map_err(map_sql_err)
}
pub(super) fn schedule_keys(db: &Connection) -> KnResult<Vec<(String, String)>> {
    let mut stmt = db.prepare(SCHEDULE).map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(map_sql_err)?;
    rows.collect::<rusqlite::Result<_>>().map_err(map_sql_err)
}
fn has_global(db: &Connection) -> KnResult<bool> {
    let mut stmt = db.prepare(GLOBAL).map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    while let Some(r) = rows.next().map_err(map_sql_err)? {
        if is_sync_key(&r.get::<_, String>(0).map_err(map_sql_err)?) {
            return Ok(true);
        }
    }
    Ok(false)
}

// 只显示仍存活的牌组，以当前覆盖值作本机预览，不能把冲突初次入库的旧值当成当前值。
const DECKS:&str="SELECT s.key,d.id,d.title,coalesce(ds.overrides,'null'),ds.updated_at,s.value
 FROM settings s JOIN review_decks d ON d.id=substr(json_extract(s.value,'$.remote.key'),15) AND json_extract(s.value,'$.remote.key') GLOB 'deckOverrides:*'
 LEFT JOIN deck_settings ds ON ds.folder_id=d.id
 WHERE s.key GLOB 'deckSyncConflict:*' AND d.deleted_at IS NULL ORDER BY s.key";
pub(super) fn decks(db: &Connection) -> KnResult<Vec<Value>> {
    let mut stmt = db.prepare_cached(DECKS).map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    let mut entries = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let text = |i: usize| row.get::<_, String>(i).map_err(map_sql_err);
        let local: Value = serde_json::from_str(&text(3)?).map_err(|_| invalid())?;
        let record: Value = serde_json::from_str(&text(5)?).map_err(|_| invalid())?;
        let remote = &record["remote"];
        if remote["key"] != record["local"]["key"] || remote.get("value").is_none() {
            return Err(invalid());
        }
        for v in [&local, &remote["value"]] {
            if !v.is_null()
                && !v
                    .as_object()
                    .is_some_and(|o| o.keys().all(|k| is_sync_key(k)))
            {
                return Err(invalid());
            }
            if v.get("fsrsVersion")
                .is_some_and(|version| version != "FSRS-6")
            {
                return Err(invalid());
            }
        }
        let key = remote["key"].as_str().ok_or_else(invalid)?;
        entries.push(json!({"id":text(0)?,"key":key,"deckId":text(1)?,"deckTitle":text(2)?,"kind":"settings","readOnly":true,
    "localValue":local,"localModifiedAt":row.get::<_,Option<i64>>(4).map_err(map_sql_err)?,"remoteValue":remote["value"],"remoteModifiedAt":remote["updatedAt"]}));
    }
    Ok(entries)
}

pub(crate) fn count(db: &Connection) -> KnResult<usize> {
    let schedules: HashSet<_> = schedule_keys(db)?.into_iter().map(|(_, id)| id).collect();
    let deck_count: i64 = db
        .query_row(
            "SELECT count(DISTINCT d.id) FROM settings s JOIN review_decks d
 ON d.id=substr(json_extract(s.value,'$.remote.key'),15) WHERE s.key GLOB 'deckSyncConflict:*'
 AND json_extract(s.value,'$.remote.key') GLOB 'deckOverrides:*' AND d.deleted_at IS NULL",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(schedules.len()
        + pending_cards(db)?.len()
        + usize::from(has_global(db)?)
        + deck_count as usize)
}

pub(super) fn projection(db: &Connection, id: &str, heads: &str) -> KnResult<Value> {
    let mut stmt = db
        .prepare_cached(
            "SELECT v.version_id,v.value,v.created_at,v.version_id=l.version_id,
 (SELECT json_extract(value,'$') FROM settings WHERE key='syncContentOrigin:'||v.version_id)
 FROM sync_content_versions v LEFT JOIN sync_content_local l ON l.node_id=v.node_id
 WHERE v.node_id=?1 AND v.version_id IN (SELECT value FROM json_each(?2)) ORDER BY v.version_id",
        )
        .map_err(map_sql_err)?;
    let mut rows = stmt.query(params![id, heads]).map_err(map_sql_err)?;
    let mut result = json!({"id":format!("content:{id}"),"nodeId":id,"kind":"content","readOnly":true,"title":id});
    let mut branches = vec![];
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let version: String = row.get(0).map_err(map_sql_err)?;
        let text: String = row.get(1).map_err(map_sql_err)?;
        let card: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
        let at: i64 = row.get(2).map_err(map_sql_err)?;
        let local = row
            .get::<_, Option<bool>>(3)
            .map_err(map_sql_err)?
            .unwrap_or(false);
        let name: Option<String> = row.get(4).map_err(map_sql_err)?;
        if !card.is_null()
            && !["title", "content", "answer"]
                .iter()
                .all(|k| card[*k].is_string())
        {
            return Err(invalid());
        }
        if local {
            result["localDeleted"] = json!(card.is_null());
            if !card.is_null() {
                result["title"] = card["title"].clone();
            }
            result["localTitle"] = card["title"].clone();
            result["localContent"] = card["content"].clone();
            result["localAnswer"] = card["answer"].clone();
            result["localModifiedAt"] = json!(at);
            result["localDeviceName"] = json!(name);
        } else {
            branches.push(json!({"versionId":version,"title":card["title"],"content":card["content"],"answer":card["answer"],"deleted":card.is_null(),"modifiedAt":at,"deviceName":name}));
        }
    }
    result["branches"] = Value::Array(branches);
    Ok(result)
}

/// 与桌面排程冲突分类同口径：对端优先、缺失时看本机事件，reading 为 todo，其余为 review。
fn schedule_category(detail: &Value) -> &'static str {
    let kind = match detail.pointer("/incoming/kind") {
        None | Some(Value::Null) => detail.pointer("/local/kind").and_then(Value::as_str),
        Some(Value::String(kind)) => Some(kind.as_str()),
        Some(_) => None,
    };
    if kind == Some("reading") {
        "todo"
    } else {
        "review"
    }
}

/// 旧记录缺少来源设备时返回 null，不推测来源；有值时与桌面读取口径一致做去空白小写。
fn record_peer_device_id(record: &Value) -> Option<String> {
    record
        .get("peerDeviceId")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty())
}

pub(super) fn schedule(db: &Connection, key: &str, id: &str) -> KnResult<Value> {
    let (raw, title): (String, Option<String>) = db
        .query_row(
            "SELECT value,(SELECT title FROM nodes WHERE id=?2) FROM settings WHERE key=?1",
            params![key, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(map_sql_err)?;
    let record: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
    let detail = &record["detail"];
    let mut out = json!({"id":key,"nodeId":id,"title":title.as_deref().unwrap_or(id),"kind":"schedule","readOnly":true});
    out["peerDeviceId"] = json!(record_peer_device_id(&record));
    out["category"] = json!(schedule_category(detail));
    for (prefix, op) in [("local", &detail["local"]), ("remote", &detail["incoming"])] {
        if op.is_null() {
            continue;
        }
        let state = op["afterState"]
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_default();
        out[format!("{prefix}ModifiedAt")] = op["reviewedAt"].clone();
        out[format!("{prefix}Summary")] = json!(state.to_string());
        out[format!("{prefix}History")] = json!([{"at":op["reviewedAt"],"rating":op["rating"],"kind":op["kind"],"action":op["action"],"stability":state["stability"],"dueAt":state["dueAt"]}]);
    }
    Ok(out)
}
pub(super) fn page_number(args: &Value, key: &str, default: usize) -> KnResult<usize> {
    match args.get(key) {
        None => Ok(default),
        Some(v) => v
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(invalid),
    }
}
pub(crate) fn list(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let request = args.as_object().ok_or_else(invalid)?;
    if request
        .keys()
        .any(|k| !matches!(k.as_str(), "offset" | "limit" | "storageSession"))
    {
        return Err(invalid());
    }
    let offset = page_number(args, "offset", 0)?;
    let limit = page_number(args, "limit", 32)?;
    if !(1..=64).contains(&limit) {
        return Err(invalid());
    }
    let tx = db.transaction().map_err(map_sql_err)?;
    let cards = pending_cards(&tx)?;
    let logs = schedule_keys(&tx)?;
    let settings = if has_global(&tx)? {
        sync_conflicts(&tx)?
    } else {
        json!([])
    };
    let entries = settings.as_array().ok_or_else(invalid)?;
    let overrides = decks(&tx)?;
    let total = cards.len() + logs.len() + entries.len() + overrides.len();
    if offset > total {
        return Err(invalid());
    }
    let end = total.min(offset + limit);
    let (mut content, mut schedules, mut groups) = (vec![], vec![], vec![]);
    for pos in offset..end {
        if let Some((id, heads)) = cards.get(pos) {
            content.push(projection(&tx, id, heads)?);
            continue;
        }
        let pos = pos - cards.len();
        if let Some((key, id)) = logs.get(pos) {
            schedules.push(schedule(&tx, key, id)?);
            continue;
        }
        let index = pos - logs.len();
        if index >= entries.len() {
            groups.push(overrides[index - entries.len()].clone());
            continue;
        }
        let item = &entries[index];
        groups.push(json!({"id":item["choiceKey"],"kind":"settings","key":item["key"],"title":item["key"],"readOnly":true,
   "localValue":item["local"]["value"],"remoteValue":item["remote"]["value"],"localModifiedAt":item["local"]["updatedAt"],"remoteModifiedAt":item["remote"]["updatedAt"]}));
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(
        json!({"content":content,"schedule":schedules,"settings":groups,"more":end<total,"nextOffset":end}),
    )
}
#[cfg(test)]
#[path = "mobile_conflicts_tests.rs"]
mod tests;
