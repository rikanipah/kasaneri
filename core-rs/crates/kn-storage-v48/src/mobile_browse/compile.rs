//! 检索语法树到参数化 SQL 条件的编译实现（零字面量拼接，复用 kn-domain 规则）。
use super::context::{BrowseSettings, ContainerGraph};
use crate::connection::format_iso_utc;
use kn_domain::due_bounds::{prop_due_bounds, PropDueBounds};
use kn_domain::search_prefix::escape_like_text;
use kn_domain::search_syntax::{SearchAstNode, SearchTerm};
use kn_domain::study_day::{offset_study_day_start, TzSpec};
use kn_kernel::KnResult;
use rusqlite::types::Value as SqlVal;
use std::collections::HashSet;

const HOLD_EXPR: &str =
    "EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND lower(tg.tag)='hold')";
const REV_ON: &str = "(n.kind='cloze' AND coalesce(r.enabled,0)=1)";

pub(super) struct CompileCtx<'a> {
    pub now: i64,
    pub tz: Option<TzSpec>,
    pub settings: BrowseSettings,
    pub decks: ContainerGraph,
    pub folders: ContainerGraph,
    pub systems: ContainerGraph,
    pub blocked: &'a HashSet<String>,
    pub args: Vec<SqlVal>,
    pub syntax_err: Option<String>,
}

impl<'a> CompileCtx<'a> {
    pub(super) fn push_text(&mut self, value: String) {
        self.args.push(SqlVal::Text(value));
    }
    fn push_int(&mut self, value: i64) {
        self.args.push(SqlVal::Integer(value));
    }
    fn push_real(&mut self, value: f64) {
        self.args.push(SqlVal::Real(value));
    }
    pub(super) fn in_list(&mut self, col: &str, ids: &[String]) -> String {
        if ids.is_empty() {
            return "0".into();
        }
        let ph = vec!["?"; ids.len()].join(",");
        for id in ids {
            self.push_text(id.clone());
        }
        format!("{col} IN ({ph})")
    }
    fn blocked_expr(&mut self) -> String {
        if self.blocked.is_empty() {
            return "0".into();
        }
        let mut ids: Vec<String> = self.blocked.iter().cloned().collect();
        ids.sort();
        self.in_list("n.id", &ids)
    }
    fn since(&self, raw_days: &str, hour: u32) -> KnResult<i64> {
        let days = raw_days
            .trim()
            .parse::<i64>()
            .unwrap_or(365_000)
            .clamp(1, 365_000);
        offset_study_day_start(self.now, hour, 1 - days, self.tz.as_ref())
    }
}

fn sql_op(op: &str) -> Option<&'static str> {
    match op {
        "=" => Some("="),
        "!=" | "<>" => Some("<>"),
        "<" => Some("<"),
        "<=" => Some("<="),
        ">" => Some(">"),
        ">=" => Some(">="),
        _ => None,
    }
}

pub(super) fn emit_node(node: &SearchAstNode, ctx: &mut CompileCtx<'_>) -> KnResult<String> {
    match node {
        SearchAstNode::And { items } => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                parts.push(emit_node(item, ctx)?);
            }
            Ok(format!("({})", parts.join(" AND ")))
        }
        SearchAstNode::Or { items } => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                parts.push(emit_node(item, ctx)?);
            }
            Ok(format!("({})", parts.join(" OR ")))
        }
        SearchAstNode::Not { inner } => Ok(format!("(NOT {})", emit_node(inner, ctx)?)),
        SearchAstNode::Term { term } => emit_term(term, ctx),
    }
}

fn emit_term(term: &SearchTerm, ctx: &mut CompileCtx<'_>) -> KnResult<String> {
    let clause = match term.field.as_str() {
        "deck" => {
            let ids = ctx.decks.matching_ids(&term.value);
            format!(
                "(n.kind='cloze' AND {})",
                ctx.in_list("r.review_deck_id", &ids)
            )
        }
        "system" => {
            let ids = ctx.systems.matching_ids(&term.value);
            ctx.in_list("s.folder_id", &ids)
        }
        "folder" => {
            let todo_ids = ctx.folders.matching_ids(&term.value);
            let sys_ids = ctx.systems.matching_ids(&term.value);
            format!(
                "({} OR {})",
                ctx.in_list("n.folder_id", &todo_ids),
                ctx.in_list("s.folder_id", &sys_ids)
            )
        }
        "tag" => emit_tag(&term.value, ctx),
        "is" => emit_state(&term.value, ctx),
        "prop" => emit_prop(term, ctx)?,
        "review" => emit_review(term, ctx),
        "rated" => emit_rated(&term.value, ctx)?,
        "added" => {
            let cutoff = ctx.since(&term.value, ctx.settings.actual_day_start_hour)?;
            ctx.push_text(format_iso_utc(cutoff));
            "n.created_at>=?".into()
        }
        "edited" => {
            let cutoff = ctx.since(&term.value, ctx.settings.actual_day_start_hour)?;
            ctx.push_text(format_iso_utc(cutoff));
            "n.updated_at>=?".into()
        }
        _ => emit_keyword(&term.value, ctx),
    };
    Ok(if term.negated {
        format!("(NOT ({clause}))")
    } else {
        format!("({clause})")
    })
}

fn emit_tag(value: &str, ctx: &mut CompileCtx<'_>) -> String {
    let norm = value.replace("::", "/").trim().to_lowercase();
    if norm.is_empty() {
        return "1".into();
    }
    let bare = norm.strip_prefix("user:").unwrap_or(&norm);
    let esc = escape_like_text(bare);
    for p in [
        bare.to_string(),
        format!("{esc}/%"),
        format!("{esc}::%"),
        format!("user:{bare}"),
        format!("user:{esc}/%"),
        format!("user:{esc}::%"),
    ] {
        ctx.push_text(p);
    }
    "EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND (lower(tg.tag)=? OR lower(tg.tag) LIKE ? ESCAPE '\\' OR lower(tg.tag) LIKE ? ESCAPE '\\' OR lower(tg.tag)=? OR lower(tg.tag) LIKE ? ESCAPE '\\' OR lower(tg.tag) LIKE ? ESCAPE '\\'))".into()
}

fn emit_state(value: &str, ctx: &mut CompileCtx<'_>) -> String {
    match value {
        "new" => "n.kind='cloze' AND coalesce(r.stage,0)=0".into(),
        "learning" => "n.kind='cloze' AND r.stage IN (1,3)".into(),
        "review" => "n.kind='cloze' AND r.stage=2".into(),
        "suspended" | "paused" => {
            format!("n.kind='cloze' AND coalesce(r.enabled,0)=0 AND NOT {HOLD_EXPR}")
        }
        "hold" => HOLD_EXPR.into(),
        "leech" => "EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND lower(tg.tag) IN ('leech','user:leech'))".into(),
        "buried" => {
            ctx.push_int(ctx.now);
            ctx.push_int(ctx.now);
            format!("(({REV_ON} AND coalesce(r.buried_until,0)>?) OR (NOT {REV_ON} AND coalesce(t.buried_until,0)>?) OR EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND lower(tg.tag)='buried'))")
        }
        "blocked" => {
            let b = ctx.blocked_expr();
            format!("(n.kind='cloze' AND {b})")
        }
        "due" => {
            ctx.push_int(ctx.now);
            ctx.push_int(ctx.now);
            let b = ctx.blocked_expr();
            ctx.push_int(ctx.now);
            ctx.push_int(ctx.now);
            format!("(NOT {HOLD_EXPR} AND (({REV_ON} AND coalesce(r.buried_until,0)<=? AND coalesce(r.due_at,0)<=? AND NOT ({b})) OR (NOT {REV_ON} AND coalesce(t.enabled,0)=1 AND coalesce(t.buried_until,0)<=? AND coalesce(t.due_at,0)<=?)))")
        }
        "push" => format!("(NOT {HOLD_EXPR} AND coalesce(t.enabled,0)=1 AND NOT {REV_ON})"),
        "completed" => format!("(n.kind<>'cloze' AND NOT {HOLD_EXPR} AND coalesce(t.enabled,0)=0)"),
        "unscheduled" => format!("(NOT {HOLD_EXPR} AND NOT {REV_ON} AND coalesce(t.enabled,0)=0)"),
        "topic" => "n.kind='topic'".into(),
        "material" | "extract" => "n.kind='material'".into(),
        "cloze" => "n.kind='cloze'".into(),
        _ => "1".into(),
    }
}

fn emit_prop(term: &SearchTerm, ctx: &mut CompileCtx<'_>) -> KnResult<String> {
    let key = term.key.as_deref().unwrap_or_default();
    let op = term.op.as_deref().unwrap_or("=");
    let Ok(num) = term.value.trim().parse::<f64>() else {
        ctx.syntax_err = Some(format!("需要数字：prop:{key}{op}{}", term.value));
        return Ok("0".into());
    };
    let Some(sop) = sql_op(op) else {
        ctx.syntax_err = Some(format!("不支持的比较符：{op}"));
        return Ok("0".into());
    };
    if key == "due" {
        let guard = format!(
            "(NOT {HOLD_EXPR} AND ((n.kind='cloze' AND coalesce(r.enabled,0)=1 AND coalesce(r.due_at,0)>0) OR (n.kind<>'cloze' AND coalesce(t.enabled,0)=1 AND coalesce(t.due_at,0)>0)))"
        );
        let due_col =
            "(CASE WHEN n.kind='cloze' AND coalesce(r.enabled,0)=1 THEN r.due_at ELSE t.due_at END)";
        let bounds = prop_due_bounds(
            ctx.now,
            ctx.settings.day_start_hour,
            op,
            num,
            ctx.tz.as_ref(),
        )?;
        return Ok(match bounds {
            PropDueBounds::AlwaysFalse => "0".into(),
            PropDueBounds::AlwaysTrue => guard,
            PropDueBounds::Range {
                min_inclusive,
                max_exclusive,
            } => {
                ctx.push_int(min_inclusive);
                ctx.push_int(max_exclusive);
                format!("({guard} AND {due_col}>=? AND {due_col}<?)")
            }
            PropDueBounds::OutsideRange {
                min_inclusive,
                max_exclusive,
            } => {
                ctx.push_int(min_inclusive);
                ctx.push_int(max_exclusive);
                format!("({guard} AND ({due_col}<? OR {due_col}>=?))")
            }
            PropDueBounds::AtLeast { min_inclusive } => {
                ctx.push_int(min_inclusive);
                format!("({guard} AND {due_col}>=?)")
            }
            PropDueBounds::Before { max_exclusive } => {
                ctx.push_int(max_exclusive);
                format!("({guard} AND {due_col}<?)")
            }
        });
    }
    let expr = match key {
        "priority" => "coalesce(n.priority,5)",
        "ivl" => "coalesce(CAST(json_extract(r.state,'$.finalIntervalDays') AS REAL),r.scheduled_days,0.0)",
        "reps" => "coalesce(r.reps,0)",
        "lapses" => "coalesce(r.lapses,0)",
        "ease" => "coalesce(r.difficulty,0.0)",
        _ => return Ok("1".into()),
    };
    ctx.push_real(num);
    Ok(format!("({expr} {sop} ?)"))
}

fn emit_review(term: &SearchTerm, ctx: &mut CompileCtx<'_>) -> String {
    let op = term.op.as_deref().unwrap_or("<=");
    let Ok(num) = term.value.trim().parse::<f64>() else {
        ctx.syntax_err = Some(format!("需要数字：review:{op}{}", term.value));
        return "0".into();
    };
    let Some(sop) = sql_op(op) else {
        ctx.syntax_err = Some(format!("不支持的比较符：{op}"));
        return "0".into();
    };
    ctx.push_real(num);
    format!("(n.kind='cloze' AND coalesce(r.reps,0) {sop} ?)")
}

fn emit_rated(value: &str, ctx: &mut CompileCtx<'_>) -> KnResult<String> {
    let mut parts = value.split(':');
    let days = parts.next().unwrap_or("1");
    let rating = parts.next().and_then(|s| s.parse::<i64>().ok());
    let cutoff = ctx.since(days, ctx.settings.day_start_hour)?;
    ctx.push_int(cutoff);
    if let Some(r) = rating {
        ctx.push_int(r);
        Ok("EXISTS(SELECT 1 FROM hist.review_log l WHERE l.node_id=n.id AND l.undone_at IS NULL AND l.reviewed_at>=? AND l.rating=?)".into())
    } else {
        Ok("EXISTS(SELECT 1 FROM hist.review_log l WHERE l.node_id=n.id AND l.undone_at IS NULL AND l.reviewed_at>=?)".into())
    }
}

fn emit_keyword(word: &str, ctx: &mut CompileCtx<'_>) -> String {
    let clean = word.replace('\0', "");
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return "1".into();
    }
    let mut branches = Vec::new();
    let lower = trimmed.to_lowercase();
    if trimmed.chars().count() >= 3 {
        let fts = format!("\"{}\"", trimmed.replace('"', "\"\""));
        ctx.push_text(fts);
        ctx.push_text(format!("%{}%", escape_like_text(&lower)));
        branches.push(
            "n.rowid IN (SELECT rowid FROM fts.nodes_substrings WHERE nodes_substrings MATCH ?)"
                .into(),
        );
        branches.push("EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND lower(tg.tag) LIKE ? ESCAPE '\\')".into());
    } else {
        for _ in 0..5 {
            ctx.push_text(lower.clone());
        }
        branches.push("(instr(lower(n.title),?)>0 OR instr(lower(n.content),?)>0 OR instr(lower(n.answer),?)>0 OR instr(lower(n.id),?)>0 OR EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=n.id AND instr(lower(tg.tag),?)>0))".into());
    }
    let deck_ids = ctx.decks.matching_ids(trimmed);
    if !deck_ids.is_empty() {
        branches.push(format!(
            "(n.kind='cloze' AND {})",
            ctx.in_list("r.review_deck_id", &deck_ids)
        ));
    }
    let folder_ids = ctx.folders.matching_ids(trimmed);
    if !folder_ids.is_empty() {
        branches.push(ctx.in_list("n.folder_id", &folder_ids));
    }
    let sys_ids = ctx.systems.matching_ids(trimmed);
    if !sys_ids.is_empty() {
        branches.push(ctx.in_list("s.folder_id", &sys_ids));
    }
    format!("({})", branches.join(" OR "))
}
