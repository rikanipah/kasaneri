//! 移动列表一次查询返回一个窗口。游标只用同一库的排序值和行号。
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub(super) fn page(db: &Connection, op: &str, a: &Value) -> KnResult<Value> {
    let browse = op == "mobileBrowse";
    let outline = op == "mobileOutline";
    let zone = a["zone"].as_str().unwrap_or("all");
    let parent = a["parentId"].as_str().filter(|x| !x.is_empty());
    let container = a["containerId"].as_str().filter(|x| !x.is_empty());
    let sort = a["sortMode"].as_str().unwrap_or_default();
    let q = a["query"].as_str().unwrap_or_default().trim();
    let limit = if outline {
        1000
    } else {
        a["limit"].as_i64().unwrap_or(200).clamp(1, 500)
    };
    let children = !browse && !outline;
    let (scope, child, order, desc) = match zone {
        "review" => (
            "n.kind='cloze' AND (?1 IS NULL OR r.review_deck_id=?1)",
            "0", "coalesce(r.due_at,0)", false,
        ),
        "system" => (
            "s.node_id IS NOT NULL AND (?1 IS NULL OR s.folder_id=?1) AND (?2=0 OR s.parent_card_id IS ?3)",
            "EXISTS(SELECT 1 FROM system_cards x JOIN nodes m ON m.id=x.node_id
                     WHERE x.parent_card_id=n.id AND m.deleted_at IS NULL)",
            "s.position", false,
        ),
        "todo" => (
            "(?1 IS NULL OR n.folder_id=?1) AND (?2=0 OR n.parent_id=coalesce(?3,n.folder_id))",
            "EXISTS(SELECT 1 FROM nodes m WHERE m.parent_id=n.id AND m.kind<>'folder' AND m.deleted_at IS NULL)",
            match sort {
                "title" | "name" => "n.title COLLATE NOCASE",
                "manual" | "position" => "n.position",
                _ => "n.updated_at",
            },
            !matches!(sort, "title" | "name" | "manual" | "position"),
        ),
        "all" if browse => ("1", "0", "n.updated_at", true),
        _ => return Err(KnError::InvalidInput("未知列表区域".into())),
    };
    let (order, desc) = if browse {
        ("n.updated_at", true)
    } else {
        (order, desc)
    };
    let direction = if desc { "DESC" } else { "ASC" };
    let cmp = if desc { "<" } else { ">" };
    let search = if q.is_empty() {
        "1"
    } else if q.chars().count() >= 3 && !q.contains('"') {
        "n.rowid IN (SELECT rowid FROM fts.nodes_substrings WHERE nodes_substrings MATCH ?4)"
    } else {
        "(instr(lower(n.title),lower(?4)) OR instr(lower(n.content),lower(?4)) OR instr(lower(n.answer),lower(?4)))"
    };
    let term = if search.starts_with("n.rowid") {
        format!("\"{q}\"")
    } else {
        q.to_string()
    };
    let after = a["afterNid"].as_i64();
    let key = if order.starts_with("n.title") {
        rusqlite::types::Value::Text(a["afterTitle"].as_str().unwrap_or_default().to_string())
    } else if order == "n.updated_at" {
        let ms = a["afterSort"].as_i64().unwrap_or_default();
        let mut value = crate::connection::format_iso_utc(ms);
        if let Some(rowid) = after {
            use rusqlite::OptionalExtension;
            if let Some(raw) = db.query_row(
                "SELECT updated_at FROM nodes WHERE rowid=?1 AND cast(round(unixepoch(updated_at,'subsec')*1000) as integer)=?2",
                params![rowid,ms], |r|r.get::<_,String>(0)
            ).optional().map_err(map_sql_err)? {
                value = raw;
            }
        }
        rusqlite::types::Value::Text(value)
    } else {
        rusqlite::types::Value::Integer(a["afterSort"].as_i64().unwrap_or_default())
    };
    let from=format!("FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state t ON t.node_id=n.id
 LEFT JOIN system_cards s ON s.node_id=n.id WHERE n.deleted_at IS NULL AND n.kind<>'folder' AND {scope} AND {search}");
    let sql=format!("SELECT n.rowid,n.id,n.title,n.kind,n.parent_id,n.folder_id,n.position,n.priority,
 cast(round(unixepoch(n.updated_at,'subsec')*1000) as integer),r.review_deck_id,r.enabled,r.due_at,r.stage,r.buried_until,
 t.enabled,t.due_at,t.buried_until,s.folder_id,s.parent_card_id,{child},
 (SELECT json_group_array(tag) FROM node_tags WHERE node_id=n.id),{order}
 {from} AND (?5 IS NULL OR ({order},n.rowid) {cmp} (?6,?5)) ORDER BY {order} {direction},n.rowid {direction} LIMIT ?7");
    let mut stmt = db.prepare(&sql).map_err(map_sql_err)?;
    let mut rows = stmt
        .query(params![
            container,
            children,
            parent,
            term,
            after,
            key,
            limit + 1
        ])
        .map_err(map_sql_err)?;
    let mut items = Vec::new();
    let mut cursor = Value::Null;
    let mut more = false;
    while let Some(r) = rows.next().map_err(map_sql_err)? {
        if items.len() == limit as usize {
            more = true;
            break;
        }
        let item = map_row(r).map_err(map_sql_err)?;
        let sort_value = if order == "n.updated_at" {
            item["updatedAt"].clone()
        } else if order.starts_with("n.title") {
            item["position"].clone()
        } else {
            json!(r.get::<_, i64>(21).map_err(map_sql_err)?)
        };
        cursor = json!({"nid":item["nid"],"sort":sort_value,"updatedAt":item["updatedAt"],"title":item["title"]});
        items.push(item);
    }
    let mut out = json!({"items":items,"hasMore":more,"nextCursor":if more{cursor}else{Value::Null},"engine":"kn-storage-v48"});
    if browse {
        let count = db
            .query_row(
                &format!("SELECT count(*) {from} AND ?4 IS NOT NULL"),
                params![container, children, parent, term],
                |r| r.get::<_, i64>(0),
            )
            .map_err(map_sql_err)?;
        out["totalCount"] = count.into();
    }
    Ok(out)
}

pub(super) fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let text = |i: usize| r.get::<_, Option<String>>(i);
    let num = |i: usize| r.get::<_, Option<i64>>(i);
    let tags: Vec<String> = serde_json::from_str(&r.get::<_, String>(20)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(20, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(
        json!({"nid":num(0)?,"id":text(1)?,"title":text(2)?,"kind":text(3)?,"parentId":text(4)?,"folderId":text(5)?,
 "position":num(6)?,"priority":num(7)?,"updatedAt":num(8)?,"deckId":text(9)?,"reviewEnabled":num(10)?==Some(1),
 "reviewDueAt":num(11)?,"reviewStage":num(12)?,"reviewBuriedUntil":num(13)?,"readingEnabled":num(14)?==Some(1),
 "readingDueAt":num(15)?,"readingBuriedUntil":num(16)?,"systemFolderId":text(17)?,"systemParentId":text(18)?,
 "hasChildren":num(19)?==Some(1),"hold":tags.iter().any(|t|t=="hold"),"tags":tags}),
    )
}
