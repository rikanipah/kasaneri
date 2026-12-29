//! 移动端卡片手动关联、手动先修与四分支关联树查询。
use std::collections::{HashSet, VecDeque};

use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, Params, TransactionBehavior};
use serde_json::{json, Value};

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}
fn text_arg<'a>(a: &'a Value, key: &str) -> Option<&'a str> {
    a.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}
#[derive(Clone)]
struct Card {
    id: String,
    title: String,
    kind: String,
}
const PREREQ_PARENTS: &str = "SELECT n.id,n.title,n.kind FROM card_dependency_overrides o JOIN nodes n ON n.id=o.dependent_id WHERE o.prerequisite_id=?1 AND o.mode='require' AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') ORDER BY n.position,n.id";
const PREREQ_CHILDREN: &str = "SELECT n.id,n.title,n.kind FROM card_dependency_overrides o JOIN nodes n ON n.id=o.prerequisite_id WHERE o.dependent_id=?1 AND o.mode='require' AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') ORDER BY n.position,n.id";
const RELATED_EDGES: &str = "SELECT r.parent_id,r.child_id,r.related_role,n.id,n.title,n.kind FROM card_relations r JOIN nodes n ON n.id=CASE WHEN r.parent_id=?1 THEN r.child_id ELSE r.parent_id END WHERE r.kind='related' AND (r.parent_id=?1 OR r.child_id=?1) AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold')";
const SYS_INFO: &str = "SELECT folder_id,parent_card_id FROM system_cards WHERE node_id=?1";
const SYS_PARENT: &str = "SELECT parent_card_id FROM system_cards WHERE node_id=?1";
const SYS_CHILDREN: &str = "SELECT n.id,n.title,n.kind FROM system_cards sc JOIN nodes n ON n.id=sc.node_id WHERE sc.parent_card_id=?1 AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') ORDER BY sc.position,n.id";
const SYS_SIBLINGS: &str = "SELECT n.id,n.title,n.kind FROM system_cards sc JOIN nodes n ON n.id=sc.node_id WHERE sc.parent_card_id IS ?1 AND sc.folder_id=?2 AND sc.node_id<>?3 AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') ORDER BY sc.position,n.id";
const TODO_CHILDREN: &str = "SELECT n.id,n.title,n.kind FROM nodes n WHERE n.parent_id=?1 AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') ORDER BY n.position,n.id";
const TODO_SIBLINGS: &str = "SELECT n.id,n.title,n.kind FROM nodes n WHERE n.parent_id=?1 AND n.id<>?2 AND n.deleted_at IS NULL AND n.kind<>'folder' AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') ORDER BY n.position,n.id";
const TODO_PARENT: &str = "SELECT parent_id FROM nodes WHERE id=?1";
const DEPENDENTS_SQL: &str = "SELECT dependent_id FROM card_dependency_overrides WHERE prerequisite_id=?1 AND mode='require'";

fn rows<P: Params>(db: &Connection, sql: &str, p: P) -> KnResult<Vec<Card>> {
    let mut stmt = db.prepare_cached(sql).map_err(map_sql_err)?;
    let mapped = stmt
        .query_map(p, |r| {
            Ok(Card {
                id: r.get(0)?,
                title: r.get(1)?,
                kind: r.get(2)?,
            })
        })
        .map_err(map_sql_err)?;
    mapped.map(|r| r.map_err(map_sql_err)).collect()
}
fn strings(db: &Connection, sql: &str, id: &str) -> KnResult<Vec<String>> {
    let mut stmt = db.prepare_cached(sql).map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([id], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    mapped.map(|r| r.map_err(map_sql_err)).collect()
}
fn load_card(db: &Connection, id: &str) -> KnResult<Option<Card>> {
    let sql = "SELECT n.id,n.title,n.kind FROM nodes n WHERE n.id=?1 AND n.deleted_at IS NULL AND n.kind<>'folder'";
    Ok(rows(db, sql, [id])?.pop())
}
fn is_hold(db: &Connection, id: &str) -> KnResult<bool> {
    let sql = "SELECT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold')";
    db.prepare_cached(sql)
        .map_err(map_sql_err)?
        .query_row([id], |r| r.get(0))
        .map_err(map_sql_err)
}
fn push(o: &mut Vec<Value>, s: &mut HashSet<String>, c: &Card, role: &str, d: i64, extra: Value) {
    if !s.insert(c.id.clone()) {
        return;
    }
    let mut row = json!({"id":c.id,"title":c.title,"kind":c.kind,"role":role,"depth":d});
    if let Some(obj) = extra.as_object() {
        for (k, v) in obj {
            row[k] = v.clone();
        }
    }
    o.push(row);
}
fn prefix(out: &mut Vec<Value>, seen: &mut HashSet<String>, chain: &[Card], cur: &Card) -> i64 {
    for (i, a) in chain.iter().enumerate() {
        push(out, seen, a, "parent", i as i64, json!(null));
    }
    let depth = chain.len() as i64;
    push(out, seen, cur, "current", depth, json!(null));
    depth
}
fn ancestors(
    db: &Connection,
    cur: &str,
    mut next: Option<String>,
    sql: &str,
) -> KnResult<Vec<Card>> {
    let mut out = Vec::new();
    let mut seen = HashSet::from([cur.to_owned()]);
    while let Some(pid) = next {
        if !seen.insert(pid.clone()) {
            break;
        }
        let Some(card) = load_card(db, &pid)? else {
            break;
        };
        if is_hold(db, &card.id)? {
            break;
        }
        next = db
            .prepare_cached(sql)
            .map_err(map_sql_err)?
            .query_row([card.id.as_str()], |r| r.get::<_, Option<String>>(0))
            .optional()
            .map_err(map_sql_err)?
            .flatten();
        out.push(card);
    }
    out.reverse();
    Ok(out)
}
fn prerequisite_rows(db: &Connection, cur: &Card) -> KnResult<Vec<Value>> {
    let parents = rows(db, PREREQ_PARENTS, [cur.id.as_str()])?;
    let children = rows(db, PREREQ_CHILDREN, [cur.id.as_str()])?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for p in &parents {
        let extra = json!({"prerequisiteDirection":"requiredBy"});
        push(&mut out, &mut seen, p, "parent", 0, extra);
    }
    let depth = if parents.is_empty() { 0 } else { 1 };
    push(&mut out, &mut seen, cur, "current", depth, json!(null));
    for c in &children {
        let extra = json!({"prerequisiteDirection":"requires"});
        push(&mut out, &mut seen, c, "child", depth + 1, extra);
    }
    Ok(out)
}
fn reverse_role(role: Option<&str>) -> String {
    match role {
        Some("parent") => "child",
        Some("child") => "parent",
        Some("sibling") => "sibling",
        _ => "related",
    }
    .to_owned()
}
type RelatedLink = (String, String, Option<String>, Card);

fn related_rows(db: &Connection, cur: &Card) -> KnResult<Vec<Value>> {
    #[cfg(test)]
    related_query_count::bump();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    push(&mut out, &mut seen, cur, "current", 0, json!(null));
    let mut stmt = db.prepare_cached(RELATED_EDGES).map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([cur.id.as_str()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                Card {
                    id: r.get(3)?,
                    title: r.get(4)?,
                    kind: r.get(5)?,
                },
            ))
        })
        .map_err(map_sql_err)?;
    let mut links = mapped
        .map(|r| r.map_err(map_sql_err))
        .collect::<KnResult<Vec<RelatedLink>>>()?;
    drop(stmt);
    links.sort_by(|a, b| (&a.0, &a.1, &a.2).cmp(&(&b.0, &b.1, &b.2)));
    for (parent_id, _child_id, role, other) in links {
        let role = if parent_id == cur.id {
            role.unwrap_or_else(|| "related".to_owned())
        } else {
            reverse_role(role.as_deref())
        };
        let extra = json!({"arrow":true});
        push(&mut out, &mut seen, &other, &role, 1, extra);
    }
    Ok(out)
}

fn system_rows(db: &Connection, cur: &Card) -> KnResult<Vec<Value>> {
    let info: Option<(String, Option<String>)> = db
        .query_row(SYS_INFO, [cur.id.as_str()], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(map_sql_err)?;
    let next = info.as_ref().and_then(|(_, p)| p.clone());
    let chain = ancestors(db, &cur.id, next, SYS_PARENT)?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let depth = prefix(&mut out, &mut seen, &chain, cur);
    let Some((folder_id, parent_card)) = info else {
        return Ok(out);
    };
    for child in rows(db, SYS_CHILDREN, [cur.id.as_str()])? {
        push(&mut out, &mut seen, &child, "child", depth + 1, json!(null));
    }
    for s in rows(db, SYS_SIBLINGS, params![parent_card, folder_id, cur.id])? {
        push(&mut out, &mut seen, &s, "sibling", depth, json!(null));
    }
    Ok(out)
}
fn todo_rows(db: &Connection, cur: &Card) -> KnResult<Vec<Value>> {
    let parent_id: Option<String> = db
        .query_row(TODO_PARENT, [cur.id.as_str()], |r| r.get(0))
        .map_err(map_sql_err)?;
    let chain = ancestors(db, &cur.id, parent_id.clone(), TODO_PARENT)?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let depth = prefix(&mut out, &mut seen, &chain, cur);
    for child in rows(db, TODO_CHILDREN, [cur.id.as_str()])? {
        push(&mut out, &mut seen, &child, "child", depth + 1, json!(null));
    }
    if let Some(pid) = parent_id {
        for s in rows(db, TODO_SIBLINGS, params![pid, cur.id])? {
            push(&mut out, &mut seen, &s, "sibling", depth, json!(null));
        }
    }
    Ok(out)
}
fn tree_for(db: &Connection, id: &str, branch: &str) -> KnResult<Value> {
    let Some(current) = load_card(db, id)? else {
        return Ok(json!({"rows": []}));
    };
    let rows = match branch {
        "prerequisite" => prerequisite_rows(db, &current)?,
        "system" => system_rows(db, &current)?,
        // memory 为直属树（与 todo 同一目录语义），不得落到 related 分支造成重复。
        "memory" | "todo" => todo_rows(db, &current)?,
        _ => related_rows(db, &current)?,
    };
    Ok(json!({"rows": rows}))
}
pub(super) fn memory_tree(db: &Connection, a: &Value) -> KnResult<Value> {
    let id = a.get("id").and_then(Value::as_str).unwrap_or_default();
    let branch = a.get("branch").and_then(Value::as_str).unwrap_or("related");
    Ok(json!({"tree": tree_for(db, id, branch)?}))
}
fn delete_related(tx: &Connection, card_id: &str, target_id: &str) -> KnResult<()> {
    let sql = "DELETE FROM card_relations WHERE kind='related' AND ((parent_id=?1 AND child_id=?2) OR (parent_id=?2 AND child_id=?1))";
    tx.execute(sql, params![card_id, target_id])
        .map_err(map_sql_err)?;
    Ok(())
}
fn ensure_live_card(db: &Connection, id: &str) -> KnResult<()> {
    if load_card(db, id)?.is_some() {
        Ok(())
    } else {
        Err(invalid("卡片不存在。"))
    }
}
pub(super) fn set_related_edge(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let card_id = write_related(&tx, a)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "tree": tree_for(db, card_id, "related")?}))
}
pub(super) fn write_related<'a>(tx: &Connection, a: &'a Value) -> KnResult<&'a str> {
    let card_id = text_arg(a, "cardId").ok_or_else(|| invalid("请选择另一张卡片。"))?;
    let target_id = text_arg(a, "targetId").ok_or_else(|| invalid("请选择另一张卡片。"))?;
    if card_id == target_id {
        return Err(invalid("请选择另一张卡片。"));
    }
    ensure_live_card(tx, card_id)?;
    ensure_live_card(tx, target_id)?;
    let role = a
        .get("role")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if role.is_some_and(|r| !matches!(r, "parent" | "child" | "sibling")) {
        return Err(invalid("关联角色无效。"));
    }
    delete_related(tx, card_id, target_id)?;
    let directed = matches!(role, Some("parent" | "child"));
    let (a_id, b_id) = if directed || card_id < target_id {
        (card_id, target_id)
    } else {
        (target_id, card_id)
    };
    let sql = "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?1,?2,'related',?3)";
    tx.execute(sql, params![a_id, b_id, role])
        .map_err(map_sql_err)?;
    Ok(card_id)
}
pub(super) fn remove_related_edge(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let card_id = text_arg(a, "cardId").ok_or_else(|| invalid("请选择另一张卡片。"))?;
    let target_id = text_arg(a, "targetId").ok_or_else(|| invalid("请选择另一张卡片。"))?;
    if card_id == target_id {
        return Err(invalid("请选择另一张卡片。"));
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    delete_related(&tx, card_id, target_id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "tree": tree_for(db, card_id, "related")?}))
}
fn ensure_cloze(db: &Connection, id: &str) -> KnResult<()> {
    match load_card(db, id)? {
        Some(card) if card.kind == "cloze" => Ok(()),
        _ => Err(invalid("请选择检测卡。")),
    }
}
fn reachable(db: &Connection, from: &str, goal: &str) -> KnResult<bool> {
    let mut seen = HashSet::from([from.to_owned()]);
    let mut queue = VecDeque::from([from.to_owned()]);
    while let Some(cur) = queue.pop_front() {
        for next in strings(db, DEPENDENTS_SQL, &cur)? {
            if next == goal {
                return Ok(true);
            }
            if seen.insert(next.clone()) {
                queue.push_back(next);
            }
        }
    }
    Ok(false)
}
pub(super) fn set_prerequisite(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let dependent_id =
        text_arg(a, "dependentId").ok_or_else(|| invalid("请选择另一张检测卡片。"))?;
    let prerequisite_id =
        text_arg(a, "prerequisiteId").ok_or_else(|| invalid("请选择另一张检测卡片。"))?;
    if dependent_id == prerequisite_id {
        return Err(invalid("请选择另一张检测卡片。"));
    }
    let enabled = a.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if enabled {
        require_edge(&tx, dependent_id, prerequisite_id)?;
    } else {
        let sql =
            "DELETE FROM card_dependency_overrides WHERE prerequisite_id=?1 AND dependent_id=?2";
        tx.execute(sql, params![prerequisite_id, dependent_id])
            .map_err(map_sql_err)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "tree": tree_for(db, dependent_id, "prerequisite")?}))
}

pub(super) fn require_edge(
    tx: &Connection,
    dependent_id: &str,
    prerequisite_id: &str,
) -> KnResult<()> {
    ensure_cloze(tx, dependent_id)?;
    ensure_cloze(tx, prerequisite_id)?;
    let exists_sql = "SELECT EXISTS(SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=?1 AND dependent_id=?2 AND mode='require')";
    let exists: bool = tx
        .query_row(exists_sql, params![prerequisite_id, dependent_id], |r| {
            r.get(0)
        })
        .map_err(map_sql_err)?;
    if !exists {
        if reachable(tx, dependent_id, prerequisite_id)? {
            return Err(invalid("这条先修关系会形成循环。"));
        }
        let insert_sql = "INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?1,?2,'require','manual') ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode='require', origin='manual'";
        tx.execute(insert_sql, params![prerequisite_id, dependent_id])
            .map_err(map_sql_err)?;
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn related_query_count_start() {
    related_query_count::start();
}

#[cfg(test)]
pub(crate) fn related_query_count_take() -> usize {
    related_query_count::take()
}

#[cfg(test)]
mod related_query_count {
    use std::cell::Cell;
    thread_local! {
        static COUNT: Cell<Option<usize>> = const { Cell::new(None) };
    }
    pub(super) fn bump() {
        COUNT.with(|c| {
            if let Some(n) = c.get() {
                c.set(Some(n + 1));
            }
        });
    }
    pub(crate) fn start() {
        COUNT.with(|c| c.set(Some(0)));
    }
    pub(crate) fn take() -> usize {
        COUNT.with(|c| c.replace(None).unwrap_or(0))
    }
}
