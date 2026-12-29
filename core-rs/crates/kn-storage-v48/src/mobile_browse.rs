//! 跨区复杂检索入口：组合上下文、范围子树、语法编译与游标分页查询。
mod compile;
mod context;

use self::compile::{emit_node, CompileCtx};
use self::context::{load_blocked, load_settings, ContainerGraph};
use crate::connection::{format_iso_utc, map_sql_err, now_millis};
use crate::mobile_rows::map_row;
use kn_domain::search_prefix::parse_card_search;
use kn_domain::search_syntax::parse_search_ast;
use kn_domain::study_day::TzSpec;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, params_from_iter, types::Value as SqlVal, Connection, OptionalExtension};
use serde_json::{json, Value};

fn syntax_error(err: String) -> Value {
    json!({"items":[],"hasMore":false,"nextCursor":null,"totalCount":0,"engine":"kn-storage-v48","error":err})
}

fn push_scope(
    zone: &str,
    container: Option<&str>,
    ctx: &mut CompileCtx<'_>,
    conds: &mut Vec<String>,
) {
    match zone {
        "review" => {
            conds.push("n.kind='cloze'".into());
            if let Some(cid) = container {
                let ids = ctx.decks.subtree(cid);
                conds.push(ctx.in_list("r.review_deck_id", &ids));
            }
        }
        "todo" => {
            if let Some(cid) = container {
                let ids = ctx.folders.subtree(cid);
                conds.push(ctx.in_list("n.folder_id", &ids));
            }
        }
        "system" => {
            conds.push("s.node_id IS NOT NULL".into());
            if let Some(cid) = container {
                let ids = ctx.systems.subtree(cid);
                conds.push(ctx.in_list("s.folder_id", &ids));
            }
        }
        _ => {
            if let Some(cid) = container {
                if cid.starts_with("review-deck:") {
                    let ids = ctx.decks.subtree(cid);
                    conds.push(format!(
                        "(n.kind='cloze' AND {})",
                        ctx.in_list("r.review_deck_id", &ids)
                    ));
                } else if cid.starts_with("system-folder:") {
                    let ids = ctx.systems.subtree(cid);
                    conds.push(ctx.in_list("s.folder_id", &ids));
                } else {
                    let ids = ctx.folders.subtree(cid);
                    conds.push(ctx.in_list("n.folder_id", &ids));
                }
            }
        }
    }
}

pub(super) fn browse(db: &Connection, a: &Value) -> KnResult<Value> {
    let zone = a["zone"].as_str().unwrap_or("all");
    if !matches!(zone, "all" | "review" | "todo" | "system") {
        return Err(KnError::InvalidInput("未知列表区域".into()));
    }
    let now = a["now"].as_i64().unwrap_or_else(now_millis);
    let tz = a["tz"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| TzSpec::Iana(s.into()));
    let query = a["query"].as_str().unwrap_or_default().trim();
    let container = a["containerId"]
        .as_str()
        .filter(|x| !x.is_empty() && *x != "__all__");
    let limit = a["limit"].as_i64().unwrap_or(200).clamp(1, 500);

    let prefix = parse_card_search(query);
    let parsed = parse_search_ast(&prefix.text);
    if let Some(err) = parsed.error {
        return Ok(syntax_error(err));
    }

    let settings = load_settings(db)?;
    let blocked = load_blocked(db, now, &settings, tz.as_ref())?;
    let decks = ContainerGraph::load(
        db,
        "SELECT id,parent_id,title FROM review_decks WHERE deleted_at IS NULL",
        None,
    )?;
    let folders = ContainerGraph::load(
        db,
        "SELECT id,parent_id,title FROM nodes WHERE kind='folder' AND deleted_at IS NULL",
        settings.default_folder_name.as_deref(),
    )?;
    let systems = ContainerGraph::load(
        db,
        "SELECT id,parent_id,title FROM system_folders WHERE deleted_at IS NULL",
        None,
    )?;

    let mut ctx = CompileCtx {
        now,
        tz,
        settings,
        decks,
        folders,
        systems,
        blocked: &blocked,
        args: Vec::new(),
        syntax_err: None,
    };
    let mut conds = vec!["n.deleted_at IS NULL AND n.kind<>'folder'".to_string()];
    push_scope(zone, container, &mut ctx, &mut conds);

    if let Some(kinds) = &prefix.kinds {
        conds.push(ctx.in_list("n.kind", kinds));
    }
    if let Some(tag) = &prefix.tag {
        let lower = tag.to_lowercase();
        if lower.is_empty() {
            conds.push("EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id)".into());
        } else if lower == "leech" {
            conds.push("EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND lower(tg.tag) IN ('leech','user:leech'))".into());
        } else if matches!(lower.as_str(), "hold" | "later" | "buried") {
            ctx.push_text(lower);
            conds.push(
                "EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND lower(tg.tag)=?)"
                    .into(),
            );
        } else {
            ctx.push_text(lower);
            conds.push("EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND instr(lower(tg.tag),?)>0)".into());
        }
    }
    if let Some(ast) = &parsed.ast {
        let expr = emit_node(ast, &mut ctx)?;
        if let Some(err) = ctx.syntax_err {
            return Ok(syntax_error(err));
        }
        conds.push(expr);
    }

    let from = "FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state t ON t.node_id=n.id LEFT JOIN system_cards s ON s.node_id=n.id";
    let base_where = conds.join(" AND ");
    let count: i64 = db
        .query_row(
            &format!("SELECT count(*) {from} WHERE {base_where}"),
            params_from_iter(ctx.args.iter()),
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;

    let mut page_args = ctx.args;
    let cursor_clause = if let Some(rowid) = a["afterNid"].as_i64() {
        let ms = a["afterSort"].as_i64().unwrap_or_default();
        let mut updated = format_iso_utc(ms);
        if let Some(raw) = db
            .query_row(
                "SELECT updated_at FROM nodes WHERE rowid=?1 AND cast(round(unixepoch(updated_at,'subsec')*1000) as integer)=?2",
                params![rowid, ms],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(map_sql_err)?
        {
            updated = raw;
        }
        page_args.push(SqlVal::Text(updated));
        page_args.push(SqlVal::Integer(rowid));
        " AND (n.updated_at,n.rowid) < (?,?)"
    } else {
        ""
    };
    page_args.push(SqlVal::Integer(limit + 1));

    // 复习浏览的两列可切换问题和答案，按页只取有界预览，避免逐卡读详情。
    let snippets = if zone == "review" {
        ",substr(n.content,1,256),substr(n.answer,1,256)"
    } else {
        ""
    };
    let sql = format!(
        "SELECT n.rowid,n.id,n.title,n.kind,n.parent_id,n.folder_id,n.position,n.priority,
         cast(round(unixepoch(n.updated_at,'subsec')*1000) as integer),r.review_deck_id,r.enabled,r.due_at,r.stage,r.buried_until,
         t.enabled,t.due_at,t.buried_until,s.folder_id,s.parent_card_id,0,
         (SELECT json_group_array(tag) FROM node_tags WHERE node_id=n.id),n.updated_at{snippets}
         {from} WHERE {base_where}{cursor_clause} ORDER BY n.updated_at DESC,n.rowid DESC LIMIT ?"
    );
    let mut stmt = db.prepare(&sql).map_err(map_sql_err)?;
    let mut rows = stmt
        .query(params_from_iter(page_args.iter()))
        .map_err(map_sql_err)?;
    let mut items = Vec::new();
    let mut cursor = Value::Null;
    let mut more = false;
    while let Some(r) = rows.next().map_err(map_sql_err)? {
        if items.len() == limit as usize {
            more = true;
            break;
        }
        let mut item = map_row(r).map_err(map_sql_err)?;
        if zone == "review" {
            item["questionSnippet"] = json!(r.get::<_, Option<String>>(22).map_err(map_sql_err)?);
            item["answerSnippet"] = json!(r.get::<_, Option<String>>(23).map_err(map_sql_err)?);
        }
        let is_blocked = item["kind"].as_str() == Some("cloze")
            && item["id"].as_str().is_some_and(|id| blocked.contains(id));
        item["blocked"] = json!(is_blocked);
        cursor = json!({"nid":item["nid"],"sort":item["updatedAt"],"updatedAt":item["updatedAt"],"title":item["title"]});
        items.push(item);
    }
    Ok(json!({
        "items": items,
        "hasMore": more,
        "nextCursor": if more { cursor } else { Value::Null },
        "totalCount": count,
        "engine": "kn-storage-v48"
    }))
}
