//! 相对建卡与选字关联。校验来源、改挂、关联和高亮均为同一次写入。
use crate::card_ops::{card_create, card_get, new_card_id, replace_tags};
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile::{blank_title, detail};
use crate::mobile_relations::{require_edge, write_related};
use crate::mobile_zone::arg_now;
use kn_kernel::{CardCreateRequest, CardDetail, KnError, KnResult};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.into())
}
fn live(db: &Connection, id: &str) -> KnResult<CardDetail> {
    card_get(db, id)?
        .filter(|c| c.deleted_at.is_none() && c.kind != "folder")
        .ok_or_else(|| invalid("参照卡片不存在。"))
}
fn text<'a>(a: &'a Value, key: &str) -> Option<&'a str> {
    a[key].as_str().filter(|s| !s.is_empty())
}

fn anchor(src: &CardDetail, a: &Value) -> KnResult<Value> {
    let stale = || invalid("未在当前卡片正文里定位到所选文字，请重新选择。");
    let answer = a["section"] == "answer";
    if answer && src.kind != "cloze" {
        return Err(stale());
    }
    let doc = crate::mobile_document::read(src)?;
    let field = &doc[usize::from(answer)];
    let quote = text(a, "quote")
        .filter(|q| !q.trim().is_empty() && !q.contains('\u{fffc}'))
        .ok_or_else(stale)?;
    let units: Vec<_> = field.raw.encode_utf16().collect();
    let needle: Vec<_> = quote.encode_utf16().collect();
    let mut hits = units
        .windows(needle.len())
        .enumerate()
        .filter(|(_, s)| *s == needle)
        .map(|(i, _)| i);
    let start = match (a["start"].as_u64(), a["end"].as_u64()) {
        (Some(s), Some(e)) => hits.find(|&i| {
            field.project(i) == s as usize && field.project(i + needle.len()) == e as usize
        }),
        (None, None) => hits.nth(a["occurrence"].as_u64().unwrap_or(0) as usize),
        _ => None,
    }
    .ok_or_else(stale)?;
    let end = start + needle.len();
    let mut m = json!({"start":start,"quote":quote,"ranges":[{"start":start,"end":end}],
        "prefix":String::from_utf16_lossy(&units[start.saturating_sub(40)..start]),
        "suffix":String::from_utf16_lossy(&units[end..units.len().min(end+40)]),
        "stamp":crate::mobile_anchors::stamp(&units)});
    if answer {
        m["section"] = json!("answer");
    }
    Ok(m)
}

fn create(
    tx: &Connection,
    src: &CardDetail,
    a: &Value,
    rel: &str,
    mode: &str,
    now: i64,
) -> KnResult<CardDetail> {
    let system = a["zone"] == "system";
    let owner = if system {
        &src.system_folder_id
    } else {
        &src.folder_id
    };
    if owner.is_none() || text(a, "containerId").is_some_and(|id| Some(id) != owner.as_deref()) {
        return Err(invalid("参照卡片已移动，请重新选择。"));
    }
    let kind = if system {
        "material"
    } else if rel == "prerequisite" {
        "cloze"
    } else {
        text(a, "kind").unwrap_or("topic")
    };
    if !matches!(kind, "topic" | "material" | "cloze") {
        return Err(invalid("无效卡片类型"));
    }
    let folder = if system {
        "folder:unfiled"
    } else {
        owner.as_deref().ok_or_else(|| invalid("目录不存在。"))?
    };
    let parent = if system {
        folder
    } else if mode == "child" {
        &src.id
    } else {
        src.parent_id.as_deref().unwrap_or(folder)
    };
    let title = match text(a, "title").map(str::trim).filter(|v| !v.is_empty()) {
        Some(t) => t.to_owned(),
        None => blank_title(tx)?,
    };
    let deck = text(a, "deckId");
    if let Some(id) = deck.filter(|_| kind == "cloze") {
        let valid: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)",
                [id],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if !valid {
            return Err(invalid("牌组不存在。"));
        }
    }
    let id = new_card_id(false);
    let req = CardCreateRequest {
        id: Some(id.clone()),
        kind: kind.into(),
        title,
        parent_id: parent.into(),
        folder_id: Some(folder.into()),
        source_id: (rel == "memory").then(|| src.id.clone()),
        content: text(a, "quote")
            .or_else(|| text(a, "content"))
            .map(str::to_owned),
        answer: text(a, "answer").map(str::to_owned),
        review_deck_id: deck.map(str::to_owned),
        system_folder_id: if system { owner.clone() } else { None },
        position: None,
        priority: None,
        now_ms: Some(now),
    };
    card_create(tx, &req)?;
    if let Some(tags) = a["tags"].as_array() {
        let tags: Vec<_> = tags
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !matches!(*s, "hold" | "buried"))
            .map(str::to_owned)
            .collect();
        replace_tags(tx, &id, &tags)?;
    }
    if system {
        let pid = if mode == "child" {
            Some(&src.id)
        } else {
            src.system_parent_id.as_ref()
        };
        tx.execute("UPDATE system_cards SET parent_card_id=?2,position=(SELECT coalesce(max(position),0)+1 FROM system_cards WHERE folder_id=?3 AND parent_card_id IS ?2) WHERE node_id=?1",params![id,pid,owner]).map_err(map_sql_err)?;
        if mode == "parent" {
            tx.execute(
                "UPDATE system_cards SET parent_card_id=?2,updated_at=?3 WHERE node_id=?1",
                params![src.id, id, now],
            )
            .map_err(map_sql_err)?;
        }
    } else if mode == "parent" {
        tx.execute(
            "UPDATE nodes SET parent_id=?2,revision=revision+1,updated_at=?3 WHERE id=?1",
            params![src.id, id, format_iso_utc(now)],
        )
        .map_err(map_sql_err)?;
    }
    live(tx, &id)
}

pub(super) fn run(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let now = arg_now(a);
    let src = live(
        &tx,
        text(a, "cardId").ok_or_else(|| invalid("缺少来源卡片。"))?,
    )?;
    let rel = text(a, "relation").unwrap_or("memory");
    let mode = text(a, "mode").unwrap_or("child");
    if !matches!(mode, "parent" | "child" | "sibling") {
        return Err(invalid("新建位置无效。"));
    }
    let mark = if a["highlight"] == true {
        Some(anchor(&src, a)?)
    } else {
        None
    };
    let dst = match text(a, "action") {
        Some("existing") if mark.is_some() => live(
            &tx,
            text(a, "targetId").ok_or_else(|| invalid("请选择另一张卡片。"))?,
        )?,
        Some("create") => create(
            &tx,
            &src,
            a,
            rel,
            if rel == "memory" { mode } else { "sibling" },
            now,
        )?,
        _ => return Err(invalid("关联操作无效。")),
    };
    if src.id == dst.id {
        return Err(invalid("请选择另一张卡片。"));
    }
    let encoded = mark.map(|mut m| {
        m["highlight"] = json!(match rel {
            "memory" if dst.kind == "material" => "extract",
            "memory" => &dst.kind,
            _ => rel,
        });
        m.to_string()
    });
    match rel {
        "memory" => {
            if let Some(m) = encoded {
                tx.execute("UPDATE nodes SET source_id=?1,anchor=?2,revision=revision+1,updated_at=?3 WHERE id=?4",params![src.id,m,format_iso_utc(now),dst.id]).map_err(map_sql_err)?;
            }
        }
        "related" => {
            write_related(&tx, &json!({"cardId":src.id,"targetId":dst.id,"role":mode}))?;
            if let Some(m) = encoded {
                tx.execute("UPDATE card_relations SET source_id=?1,anchor=?3 WHERE kind='related' AND ((parent_id=?1 AND child_id=?2) OR (parent_id=?2 AND child_id=?1))",params![src.id,dst.id,m]).map_err(map_sql_err)?;
            }
        }
        "prerequisite" => {
            let (dep, pre, column) = if mode == "parent" {
                (&dst.id, &src.id, "prerequisite_anchor")
            } else {
                (&src.id, &dst.id, "dependent_anchor")
            };
            require_edge(&tx, dep, pre)?;
            if let Some(m) = encoded {
                tx.execute(&format!("UPDATE card_dependency_overrides SET {column}=?3 WHERE dependent_id=?1 AND prerequisite_id=?2"),params![dep,pre,m]).map_err(map_sql_err)?;
            }
        }
        _ => return Err(invalid("关联类型无效。")),
    }
    let mut out = json!({"targetCard":detail(&tx,&dst.id)?});
    if a["highlight"] == true {
        out["card"] = detail(&tx, &src.id)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::LibraryConn;
    use crate::mobile::call;
    #[test]
    fn references_and_highlights_are_atomic() -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("kn-ref-{}", uuid::Uuid::new_v4()));
        let mut lib = LibraryConn::open(&dir, true)?;
        let db = &mut lib.conn;
        for (id, kind) in [("src", "cloze"), ("topic", "topic")] {
            call(
                db,
                "mobileCardSave",
                json!({"id":id,"kind":kind,"parentId":"folder:unfiled","folderId":"folder:unfiled","title":"来源","content":"🍎文字文字","answer":"答案"}),
            )?;
        }
        let args = json!({"cardId":"src","action":"create","highlight":true,"quote":"文字","start":4,"end":6,"kind":"material","mode":"child"});
        let first = run(db, &args)?;
        let child = first["targetCard"]["id"].as_str().ok_or("无子卡")?;
        assert_eq!(first["targetCard"]["parentId"], "src");
        assert_eq!(first["card"]["anchorHighlights"][0]["start"], 4);
        assert_eq!(first["card"]["anchorHighlights"][0]["kind"], "extract");
        let parent = run(
            db,
            &json!({"cardId":child,"zone":"system","mode":"parent","action":"create"}),
        )?;
        assert_eq!(
            detail(db, child)?["systemParentId"],
            parent["targetCard"]["id"]
        );
        let mut bad = args.clone();
        bad["start"] = json!(0);
        assert!(run(db, &bad).is_err());
        let mut edge = json!({"cardId":"src","action":"existing","relation":"related","highlight":true,"targetId":"topic","section":"answer","quote":"答案","mode":"sibling"});
        let r = run(db, &edge)?;
        assert!(r["card"]["anchorHighlights"]
            .as_array()
            .ok_or("无高亮")?
            .iter()
            .any(|m| m["relation"] == "related" && m["section"] == "answer"));
        edge["relation"] = json!("prerequisite");
        assert!(run(db, &edge).is_err());
        edge["action"] = json!("create");
        let other = run(db, &edge)?;
        edge["action"] = json!("existing");
        edge["targetId"] = other["targetCard"]["id"].clone();
        edge["mode"] = json!("parent");
        assert!(run(db, &edge).is_err());
        let count = |db: &Connection| {
            db.query_row("SELECT count(*) FROM nodes", [], |r| r.get::<_, i64>(0))
        };
        let before = count(db)?;
        assert!(run(
            db,
            &json!({"cardId":"topic","action":"create","relation":"prerequisite"})
        )
        .is_err());
        assert_eq!(count(db)?, before);
        assert!(crate::invariants::assert_all_db_invariants(db)?.ok);
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
