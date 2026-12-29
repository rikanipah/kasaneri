//! 挂载库只读冲突详情：按列表条目或卡号补全排程两侧学习记录与内容附件、高亮、阅读点，不写库、不导出整库。
use crate::card_ops::card_get;
use crate::connection::map_sql_err;
use crate::mobile_conflicts::{
    decks, invalid, page_number, pending_cards, projection, schedule, schedule_keys,
};
use crate::mobile_setting_sync::sync_conflicts;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

#[path = "mobile_conflict_adjudicable.rs"]
mod adjudicable;
const MAX_LIMIT: usize = 64;
const MAX_ID: usize = 512;
const MAX_ANCESTORS: usize = 32;
const MAX_CHILDREN: usize = 200;

fn not_found() -> KnError {
    KnError::InvalidInput("未找到该冲突或数据已处理，请重新查看冲突列表。".into())
}

fn request(args: &Value) -> KnResult<(String, usize, usize)> {
    let object = args.as_object().ok_or_else(invalid)?;
    if object
        .keys()
        .any(|k| !matches!(k.as_str(), "id" | "offset" | "limit" | "storageSession"))
    {
        return Err(invalid());
    }
    if object
        .get("storageSession")
        .is_some_and(|value| !value.is_string())
    {
        return Err(invalid());
    }
    let id = args["id"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= MAX_ID)
        .ok_or_else(invalid)?;
    let offset = page_number(args, "offset", 0)?;
    let limit = page_number(args, "limit", 32)?;
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(invalid());
    }
    Ok((id.to_owned(), offset, limit))
}

fn parse_json_field(value: &Value) -> Value {
    match value {
        Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        Value::Null => Value::Null,
        other => other.clone(),
    }
}

fn op_row(op: &Value) -> Value {
    let state = parse_json_field(&op["afterState"]);
    let before = parse_json_field(&op["beforeState"]);
    let details = parse_json_field(&op["details"]);
    let kind = op["kind"].as_str().unwrap_or_default();
    let category = match kind {
        "reading" => "todo",
        "fsrs" => "review",
        _ => "operation",
    };
    let due = if state["dueAt"].is_null() {
        state["due"].clone()
    } else {
        state["dueAt"].clone()
    };
    json!({
        "id": op["id"],
        "nodeId": op["nodeId"],
        "at": op["reviewedAt"],
        "reviewedAt": op["reviewedAt"],
        "category": category,
        "kind": op["kind"],
        "action": op["action"],
        "rating": op["rating"],
        "algorithmVersion": op["algorithmVersion"],
        "undone": !op["undoneAt"].is_null(),
        "undoneAt": op["undoneAt"],
        "stability": state["stability"],
        "difficulty": state["difficulty"],
        "dueAt": due,
        "intervalDays": state["scheduledDays"],
        "beforeState": before,
        "afterState": state,
        "details": details
    })
}

fn schedule_detail(db: &Connection, key: &str, offset: usize, limit: usize) -> KnResult<Value> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    let record: Value = serde_json::from_str(&raw.ok_or_else(not_found)?).map_err(|_| invalid())?;
    let archived = record["archived"].as_bool().unwrap_or(false)
        || record["archived"].as_i64().is_some_and(|value| value != 0);
    if archived {
        return Err(not_found());
    }
    let detail = &record["detail"];
    if !detail.is_object() {
        return Err(invalid());
    }
    let node_id = detail["nodeId"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let mut out = schedule(db, key, node_id)?;
    let adjudicable = adjudicable::adjudicable_conflict(db, &record, node_id, key)?;
    out["adjudicable"] = json!(adjudicable);
    let local_op_id = detail["local"]["id"].as_str().filter(|s| !s.is_empty());
    let remote_op_id = detail["incoming"]["id"].as_str().filter(|s| !s.is_empty());
    out["localOpId"] = json!(local_op_id);
    out["remoteOpId"] = json!(remote_op_id);
    out["pair"] = match (local_op_id, remote_op_id) {
        (Some(left), Some(right)) if left != right => {
            let mut pair = vec![left, right];
            pair.sort_unstable();
            json!(pair)
        }
        _ => json!([]),
    };
    let mut local_rows = Vec::new();
    if detail["local"].is_object() {
        local_rows.push(op_row(&detail["local"]));
    }
    let history = crate::card_history::history(db, &json!({"id": node_id, "category": "all"}))?;
    if let Some(rows) = history["rows"].as_array() {
        for row in rows {
            if local_op_id.is_some_and(|id| row["id"].as_str() == Some(id)) {
                continue;
            }
            local_rows.push(row.clone());
        }
    }
    let remote_rows = if detail["incoming"].is_object() {
        vec![op_row(&detail["incoming"])]
    } else {
        Vec::new()
    };
    let local_total = local_rows.len();
    let remote_total = remote_rows.len();
    let total = local_total.max(remote_total);
    if offset > total {
        return Err(invalid());
    }
    let end = total.min(offset + limit);
    let page =
        |rows: &[Value]| -> Vec<Value> { rows.iter().skip(offset).take(limit).cloned().collect() };
    out["localHistory"] = Value::Array(page(&local_rows));
    out["remoteHistory"] = Value::Array(page(&remote_rows));
    out["localHistoryTotal"] = json!(local_total);
    out["remoteHistoryTotal"] = json!(remote_total);
    out["offset"] = json!(offset);
    out["limit"] = json!(limit);
    out["more"] = json!(end < total);
    out["nextOffset"] = json!(end);
    Ok(out)
}

fn text_asset_ids(text: &str, out: &mut BTreeSet<String>) {
    for token in text.split("[[asset:").skip(1) {
        if let Some(id) = token.split(['|', ']']).next().filter(|s| !s.is_empty()) {
            out.insert(id.to_owned());
        }
    }
}

fn asset_objects(db: &Connection, ids: &BTreeSet<String>) -> KnResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let requested = json!(ids.iter().collect::<Vec<_>>()).to_string();
    let mut stmt = db
        .prepare_cached(
            "SELECT id,filename,mime,size FROM assets WHERE id IN (SELECT value FROM json_each(?1))",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([requested], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut found = HashMap::new();
    for row in rows {
        let (id, filename, mime, size) = row.map_err(map_sql_err)?;
        found.insert(id, (filename, mime, size));
    }
    Ok(ids
        .iter()
        .map(|id| match found.get(id) {
            Some((filename, mime, size)) => {
                json!({"id":id,"filename":filename,"mime":mime,"size":size})
            }
            None => {
                json!({"id":id,"filename":id,"mime":Value::Null,"size":Value::Null,"missing":true})
            }
        })
        .collect())
}

fn local_attachments(db: &Connection, node_id: &str) -> KnResult<Value> {
    let mut stmt = db
        .prepare_cached(
            "SELECT na.asset_id,a.filename,a.mime,a.size FROM node_assets na
 LEFT JOIN assets a ON a.id=na.asset_id WHERE na.node_id=?1 ORDER BY na.asset_id",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([node_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        let (id, filename, mime, size) = row.map_err(map_sql_err)?;
        match filename {
            Some(name) => out.push(json!({"id":id,"filename":name,"mime":mime,"size":size})),
            None => out.push(
                json!({"id":id,"filename":id,"mime":Value::Null,"size":Value::Null,"missing":true}),
            ),
        }
    }
    Ok(Value::Array(out))
}

fn enrich_branch(db: &Connection, node_id: &str, branch: &Value) -> KnResult<Value> {
    let mut out = branch.clone();
    let deleted = branch["deleted"].as_bool().unwrap_or(false);
    let content = if deleted {
        ""
    } else {
        branch["content"].as_str().unwrap_or_default()
    };
    let answer = if deleted {
        ""
    } else {
        branch["answer"].as_str().unwrap_or_default()
    };
    let mut ids = BTreeSet::new();
    text_asset_ids(content, &mut ids);
    text_asset_ids(answer, &mut ids);
    out["attachments"] = json!(asset_objects(db, &ids)?);
    if deleted {
        out["highlights"] = json!([]);
    } else {
        let doc = [
            crate::mobile_document::Field::new(content, "[]")?,
            crate::mobile_document::Field::new(answer, "[]")?,
        ];
        out["highlights"] = crate::mobile_anchors::project(db, node_id, &doc)?;
    }
    Ok(out)
}

fn content_detail(db: &Connection, node_id: &str, offset: usize, limit: usize) -> KnResult<Value> {
    let heads = pending_cards(db)?
        .into_iter()
        .find(|(node, _)| node == node_id)
        .map(|(_, heads)| heads)
        .ok_or_else(not_found)?;
    let mut out = projection(db, node_id, &heads)?;
    let local_deleted = out["localDeleted"].as_bool().unwrap_or(false);
    let card = if local_deleted {
        None
    } else {
        card_get(db, node_id)?.filter(|card| card.deleted_at.is_none() && card.kind != "folder")
    };
    match &card {
        Some(card) => {
            let doc = crate::mobile_document::read(card)?;
            out["localAttachments"] = local_attachments(db, node_id)?;
            out["localHighlights"] = crate::mobile_anchors::project(db, node_id, &doc)?;
            out["localReadingPoints"] = crate::mobile_points::project(db, node_id, &doc)?;
        }
        None => {
            out["localAttachments"] = json!([]);
            out["localHighlights"] = json!([]);
            out["localReadingPoints"] = json!([]);
        }
    }
    let branches = out["branches"].as_array().cloned().ok_or_else(invalid)?;
    let total = branches.len();
    if offset > total {
        return Err(invalid());
    }
    let end = total.min(offset + limit);
    let mut page = Vec::with_capacity(end - offset);
    for branch in &branches[offset..end] {
        page.push(enrich_branch(db, node_id, branch)?);
    }
    out["branches"] = Value::Array(page);
    out["branchesTotal"] = json!(total);
    out["offset"] = json!(offset);
    out["limit"] = json!(limit);
    out["more"] = json!(end < total);
    out["nextOffset"] = json!(end);
    Ok(out)
}

fn setting_detail(db: &Connection, id: &str) -> KnResult<Value> {
    let items = sync_conflicts(db)?;
    let item = items
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["choiceKey"].as_str() == Some(id))
        .ok_or_else(not_found)?;
    Ok(json!({
        "id": item["choiceKey"],
        "kind": "settings",
        "key": item["key"],
        "title": item["key"],
        "readOnly": true,
        "localValue": item["local"]["value"],
        "remoteValue": item["remote"]["value"],
        "localModifiedAt": item["local"]["updatedAt"],
        "remoteModifiedAt": item["remote"]["updatedAt"],
        "peer": item["peer"],
        "detectedAt": item["detectedAt"]
    }))
}

fn deck_detail(db: &Connection, id: &str) -> KnResult<Value> {
    decks(db)?
        .into_iter()
        .find(|entry| entry["id"].as_str() == Some(id) || entry["choiceKey"].as_str() == Some(id))
        .ok_or_else(not_found)
}

fn structure_detail(db: &Connection, node_id: &str) -> KnResult<Value> {
    if node_id.is_empty() {
        return Err(not_found());
    }
    type NodeRow = (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        String,
        i64,
        bool,
    );
    let row: Option<NodeRow> = db
        .query_row(
            "SELECT id,parent_id,folder_id,source_id,kind,title,position,deleted_at IS NOT NULL FROM nodes WHERE id=?1",
            [node_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()
        .map_err(map_sql_err)?;
    let (id, parent_id, folder_id, source_id, kind, title, position, deleted) =
        row.ok_or_else(not_found)?;
    let mut ancestors = Vec::new();
    let mut cursor = parent_id.clone();
    let mut seen = HashSet::new();
    seen.insert(id.clone());
    while let Some(parent) = cursor {
        if ancestors.len() >= MAX_ANCESTORS || !seen.insert(parent.clone()) {
            break;
        }
        let next: Option<(String, Option<String>, String, String, bool)> = db
            .query_row(
                "SELECT id,parent_id,kind,title,deleted_at IS NOT NULL FROM nodes WHERE id=?1",
                [&parent],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(map_sql_err)?;
        let Some((pid, next_parent, pkind, ptitle, pdeleted)) = next else {
            break;
        };
        ancestors.push(json!({"id":pid,"title":ptitle,"kind":pkind,"deleted":pdeleted}));
        cursor = next_parent;
    }
    let mut stmt = db
        .prepare_cached(
            "SELECT id,title,kind,position,deleted_at IS NOT NULL FROM nodes
 WHERE parent_id=?1 ORDER BY position,id LIMIT ?2",
        )
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map(params![node_id, (MAX_CHILDREN + 1) as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })
        .map_err(map_sql_err)?;
    let mut children = Vec::new();
    let mut truncated = false;
    for row in rows {
        let (cid, ctitle, ckind, cpos, cdel) = row.map_err(map_sql_err)?;
        if children.len() == MAX_CHILDREN {
            truncated = true;
            break;
        }
        children.push(json!({"id":cid,"title":ctitle,"kind":ckind,"position":cpos,"deleted":cdel}));
    }
    Ok(json!({
        "id": format!("structure:{node_id}"),
        "nodeId": node_id,
        "kind": "structure",
        "readOnly": true,
        "title": title,
        "node": {
            "id": id,
            "parentId": parent_id,
            "folderId": folder_id,
            "sourceId": source_id,
            "kind": kind,
            "title": title,
            "position": position,
            "deleted": deleted
        },
        "ancestors": ancestors,
        "children": children,
        "childrenTruncated": truncated
    }))
}

fn single_page(offset: usize) -> KnResult<()> {
    if offset == 0 {
        Ok(())
    } else {
        Err(invalid())
    }
}

pub(crate) fn detail(db: &Connection, args: &Value) -> KnResult<Value> {
    let (id, offset, limit) = request(args)?;
    if let Some(node_id) = id.strip_prefix("content:") {
        return content_detail(db, node_id, offset, limit);
    }
    if id.starts_with("syncConflictRecord:") {
        return schedule_detail(db, &id, offset, limit);
    }
    if id.starts_with("settingChoice:") {
        return single_page(offset).and_then(|()| setting_detail(db, &id));
    }
    if id.starts_with("deckSyncConflict:") || id.starts_with("deckChoice:") {
        return single_page(offset).and_then(|()| deck_detail(db, &id));
    }
    if let Some(node_id) = id.strip_prefix("structure:") {
        return single_page(offset).and_then(|()| structure_detail(db, node_id));
    }
    if pending_cards(db)?.iter().any(|(node, _)| node == &id) {
        return content_detail(db, &id, offset, limit);
    }
    if let Some((key, _)) = schedule_keys(db)?.into_iter().find(|(_, node)| node == &id) {
        return schedule_detail(db, &key, offset, limit);
    }
    Err(not_found())
}

#[cfg(test)]
#[path = "mobile_conflicts_detail_tests.rs"]
mod tests;
