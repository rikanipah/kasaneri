//! 与桌面 clear-exchange / clear-receipts 共用线格式。摘要依赖结构体字段声明顺序。
use super::{history::setting, invalid};
use crate::connection::map_sql_err;
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

// 对齐 study/store/clear-exchange-sql.ts，历史表显式限定到挂载库。
const IDENTITY: &str = r#"SELECT n.kind,n.priority,r.enabled AS review,s.enabled AS push,r.review_deck_id AS deck,
      EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold') AS held
    FROM nodes n JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE n.id=? AND n.deleted_at IS NULL AND n.kind<>'folder'"#;
const LEDGER: &str = r#"SELECT 'reading' AS kind,event_id,reviewed_at,action,undone_at FROM hist.reading_log WHERE node_id=?
    UNION ALL SELECT 'schedule',event_id,reviewed_at,NULL,undone_at FROM hist.study_operations
    WHERE node_id=? AND session_id IN ('sync-schedule-v1','sync-priority-v1')
    UNION ALL SELECT 'local',event_id,reviewed_at,after_state,undone_at FROM hist.study_operations private
    WHERE node_id=? AND session_id='card-history-v1' AND kind='schedule' AND
    CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.operation') END IN ('priority','excerpt')
    AND event_id NOT IN (SELECT json_extract(after_state,'$.priorityOrigin') FROM hist.study_operations
      WHERE node_id=? AND session_id='sync-priority-v1' AND json_type(after_state,'$.priorityOrigin')='text')
    AND NOT EXISTS (SELECT 1 FROM hist.study_operations proof
      WHERE proof.event_id='schedule:'||private.event_id AND proof.node_id=private.node_id
      AND proof.session_id='sync-schedule-v1' AND proof.reviewed_at=private.reviewed_at
      AND proof.undone_at IS private.undone_at AND json_extract(private.after_state,'$.operation')='excerpt'
      AND json_extract(proof.after_state,'$.compensation')=1
      AND json_extract(json_extract(proof.after_state,'$.details'),'$.excerptEvent')=private.event_id)
    UNION ALL SELECT 'anki',json_array(source_key,review_id,card_id),reviewed_at,raw,NULL FROM hist.anki_review_log
    WHERE node_id=? ORDER BY kind,event_id"#;
pub(crate) const UNRESOLVED: &str = r#"SELECT 1 FROM hist.study_operations o WHERE node_id=? AND session_id NOT IN (?, 'sync-schedule-v1','sync-priority-v1')
    AND NOT COALESCE((session_id='card-history-v1' AND kind='schedule' AND
    CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.operation') END IN ('priority','excerpt')),0)
    AND NOT EXISTS(SELECT 1 FROM hist.review_log WHERE node_id=o.node_id AND event_id=o.event_id AND o.kind='fsrs')
    AND NOT EXISTS(SELECT 1 FROM hist.reading_log WHERE node_id=o.node_id AND event_id=o.event_id AND o.kind='reading')
    UNION ALL SELECT 1 FROM settings WHERE
    (key GLOB 'syncPendingOp:*' OR key GLOB 'syncConflictRecord:*' OR key GLOB 'clearRatingPending:*')
    AND CASE WHEN NOT json_valid(value) THEN 1
      WHEN key GLOB 'syncConflictRecord:*' AND json_extract(value,'$.archived')=1
        AND json_extract(value,'$.reason')='replayed-rejoin'
        AND EXISTS (SELECT 1 FROM hist.study_operations proof
          WHERE proof.event_id=json_extract(settings.value,'$.detail.local.id')
          AND proof.node_id=json_extract(settings.value,'$.detail.nodeId')
          AND proof.session_id='sync-schedule-v1' AND proof.undone_at IS NULL
          AND json_extract(proof.after_state,'$.replayedRejoin')=json_extract(settings.value,'$.detail.incoming.id'))
      THEN 0 ELSE
      (json_extract(value,'$.nodeId')=? OR json_extract(value,'$.detail.nodeId')=? OR json_extract(value,'$.fact.cardId')=?)
      END LIMIT 1"#;
const RELEASE: &str = r#"UPDATE settings SET key='syncPendingOp:'||json_extract(value,'$.id')
    WHERE key GLOB ? AND key=?||json_extract(value,'$.id') AND json_extract(value,'$.nodeId')=?"#;
const PENDING: &str = r#"DELETE FROM settings WHERE key GLOB 'syncPendingOp:*' AND json_valid(value)
    AND json_extract(value,'$.nodeId')=? AND json_extract(value,'$.kind') IN ('fsrs','reading','schedule')
    AND key='syncPendingOp:'||json_extract(value,'$.id') RETURNING value"#;
const CONFLICTS: &str = r#"DELETE FROM settings WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value)
    AND json_extract(value,'$.detail.nodeId')=? AND json_extract(value,'$.detail.incoming.kind') IN ('fsrs','reading','schedule')
    RETURNING json_extract(value,'$.detail.incoming') AS value"#;
const CONTENT: &str = r#"UPDATE sync_content_versions SET value=json_remove(value,'$.todoStart')
    WHERE node_id=? AND CASE WHEN json_valid(value) THEN json_type(value,'$.todoStart') END IS NOT NULL"#;

pub(crate) fn local_clear_id(db: &Connection, id: &str) -> KnResult<Option<String>> {
    db.query_row("SELECT event_id FROM hist.study_operations WHERE node_id=?1 AND session_id='study-clear-v1' ORDER BY rowid DESC LIMIT 1",[id],|r|r.get(0)).optional().map_err(map_sql_err)
}

pub(crate) fn retire(db: &Connection, id: &str) -> KnResult<()> {
    for sql in [PENDING, CONFLICTS] {
        let mut stmt = db.prepare(sql).map_err(map_sql_err)?;
        let mut rows = stmt.query([id]).map_err(map_sql_err)?;
        while let Some(row) = rows.next().map_err(map_sql_err)? {
            let raw: String = row.get(0).map_err(map_sql_err)?;
            let op: Value = serde_json::from_str(&raw).map_err(|_| invalid("无效的同步记录"))?;
            let Some(event) = op["id"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if op["nodeId"] != id {
                continue;
            }
            let kind = match op["kind"].as_str() {
                Some("fsrs") => "review",
                Some("reading") => "reading",
                _ => "study",
            };
            db.execute(
                "INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?1,?2)",
                [kind, event],
            )
            .map_err(map_sql_err)?;
        }
    }
    db.execute(CONTENT, [id]).map_err(map_sql_err)?;
    if db.query_row("SELECT EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='kind_todo_undo')",[],|r|r.get::<_,bool>(0)).map_err(map_sql_err)? {
        db.execute("DELETE FROM temp.kind_todo_undo WHERE node_id=?1",[id]).map_err(map_sql_err)?;
    }
    Ok(())
}

#[derive(Serialize, Clone)]
pub(crate) struct Identity {
    pub(crate) kind: String,
    pub(crate) priority: Option<i64>,
    pub(crate) review: Option<i64>,
    pub(crate) push: i64,
    pub(crate) deck: Option<String>,
    pub(crate) held: i64,
}
#[derive(Serialize, Clone)]
pub(crate) struct Ledger {
    kind: String,
    event_id: String,
    reviewed_at: i64,
    action: Option<String>,
    undone_at: Option<i64>,
}
pub(crate) type Rating = (String, i64, i64, Option<i64>);
pub(crate) struct Base {
    pub(crate) identity: Identity,
    pub(crate) ledger: Vec<Ledger>,
    pub(crate) reviews: Vec<Rating>,
    pub(crate) eligible: bool,
}
pub(crate) fn baseline(db: &Connection, id: &str) -> rusqlite::Result<Base> {
    let identity = db.query_row(IDENTITY, [id], |r| {
        Ok(Identity {
            kind: r.get(0)?,
            priority: r.get(1)?,
            review: r.get(2)?,
            push: r.get(3)?,
            deck: r.get(4)?,
            held: r.get(5)?,
        })
    })?;
    let ledger = db
        .prepare(LEDGER)?
        .query_map([id; 5], |r| {
            Ok(Ledger {
                kind: r.get(0)?,
                event_id: r.get(1)?,
                reviewed_at: r.get(2)?,
                action: r.get(3)?,
                undone_at: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut reviews=db.prepare("SELECT event_id,reviewed_at,rating,undone_at FROM hist.review_log WHERE node_id=?1 ORDER BY rowid")?.query_map([id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?.collect::<rusqlite::Result<Vec<Rating>>>()?;
    // JS 字符串比较按 UTF-16 码元排序。
    reviews.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let eligible = identity.kind == "cloze"
        && identity.review == Some(1)
        && identity.push == 0
        && identity.held == 0
        && db
            .query_row(UNRESOLVED, [id, "study-clear-v1", id, id, id], |_| Ok(()))
            .optional()?
            .is_none();
    Ok(Base {
        identity,
        ledger,
        reviews,
        eligible,
    })
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Core {
    pub(crate) card_id: String,
    pub(crate) clear_id: String,
    pub(crate) previous: Option<String>,
    pub(crate) at: i64,
    pub(crate) digest: String,
    pub(crate) review_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reset_priority: Option<i64>,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Link {
    pub(crate) receipt: String,
    pub(crate) proof: String,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Marker {
    #[serde(flatten)]
    pub(crate) core: Core,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) continuity: Option<Link>,
}
pub(crate) struct Captured {
    pub(crate) marker: Marker,
    pub(crate) origin: Option<String>,
    pub(crate) receipt: Option<String>,
}
pub(crate) fn encode(value: &impl Serialize) -> KnResult<String> {
    serde_json::to_string(value).map_err(|_| invalid("无法编码归零凭据"))
}
pub(crate) fn hash(value: &impl Serialize) -> KnResult<String> {
    Ok(format!("{:x}", Sha256::digest(encode(value)?.as_bytes())))
}
pub(crate) fn fingerprint(core: &Core, base: &Base) -> KnResult<String> {
    let mut h = Sha256::new();
    h.update(encode(&(
        &core.card_id,
        &core.clear_id,
        &core.previous,
        core.at,
        core.review_count,
        &base.identity,
        &base.ledger,
    ))?);
    if let Some(priority) = core.reset_priority {
        h.update(encode(&("priority", priority))?);
    }
    for rating in &base.reviews {
        h.update(encode(rating)?);
    }
    Ok(format!("{:x}", h.finalize()))
}
pub(crate) fn valid_event(event: &str) -> bool {
    event
        .get(..6)
        .is_some_and(|s| s.eq_ignore_ascii_case("clear:"))
        && event.len() == 42
        && uuid::Uuid::parse_str(&event[6..]).is_ok()
}
pub(crate) fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
pub(crate) fn valid_card(id: &str) -> bool {
    !id.trim().is_empty() && id.encode_utf16().count() <= 256
}
pub(crate) fn valid_time(at: i64) -> bool {
    (1..=253402207200000).contains(&at)
}
pub(crate) fn parse_prior(raw: &str) -> Option<Core> {
    let value: Value = serde_json::from_str(raw).ok()?;
    value.get("previous")?;
    if ["resetPriority", "continuity"]
        .iter()
        .any(|key| value.get(*key).is_some_and(Value::is_null))
    {
        return None;
    }
    let Marker {
        mut core,
        continuity,
    } = serde_json::from_value(value).ok()?;
    if !valid_card(&core.card_id)
        || !valid_event(&core.clear_id)
        || !valid_time(core.at)
        || !digest(&core.digest)
        || core.review_count as u64 > 9007199254740991
        || core
            .previous
            .as_ref()
            .is_some_and(|p| !valid_event(p) || p == &core.clear_id)
        || !(1..=10).contains(&core.reset_priority.unwrap_or(5))
    {
        return None;
    }
    if let Some(link) = continuity {
        if core.previous.is_none()
            || core.review_count != 0
            || !digest(&link.receipt)
            || !digest(&link.proof)
        {
            return None;
        }
    }
    if core.reset_priority == Some(5) {
        core.reset_priority = None;
    }
    Some(core)
}

pub(crate) fn capture(db: &Connection, id: &str, now: i64, priority: i64) -> KnResult<Captured> {
    let previous = local_clear_id(db, id)?;
    if !valid_card(id)
        || !valid_time(now)
        || !(1..=10).contains(&priority)
        || previous.as_deref().is_some_and(|p| !valid_event(p))
    {
        return Err(invalid("无效的归零标识、时间或优先度"));
    }
    let base = baseline(db, id).map_err(map_sql_err)?;
    let mut core = Core {
        card_id: id.to_owned(),
        clear_id: format!("clear:{}", uuid::Uuid::new_v4()),
        previous,
        at: 0,
        digest: String::new(),
        review_count: base.reviews.len(),
        reset_priority: None,
    };
    let origin = if base.eligible && core.previous.is_none() {
        Some(fingerprint(&core, &base)?)
    } else {
        None
    };
    core.at = now;
    core.reset_priority = (priority != 5).then_some(priority);
    // 桌面 captureClearMarker 在 priority==5 时省略该字段；序列化省略 None 即逐字节一致。
    core.digest = fingerprint(&core, &base)?;
    let mut receipt = None;
    let mut continuity = None;
    if let Some(old) = &core.previous {
        if let Some(raw) = setting(db, &format!("clearMarker:{old}"))? {
            // 非法旧凭据无法可靠重建 JS 对象字段顺序，拒绝覆盖。
            let prior = parse_prior(&raw).ok_or_else(|| invalid("上一代归零凭据无效"))?;
            let r = hash(&prior)?;
            if base.eligible
                && base.reviews.is_empty()
                && base.ledger.is_empty()
                && base.identity.priority == Some(prior.reset_priority.unwrap_or(5))
                && prior.card_id == id
                && &prior.clear_id == old
                && prior.previous.is_none()
            {
                if let Some(source) = setting(db, &format!("clearOriginHash:{old}"))?
                    .and_then(|v| serde_json::from_str::<String>(&v).ok())
                    .filter(|s| digest(s))
                {
                    continuity = Some(Link {
                        receipt: r.clone(),
                        proof: hash(&(&core, &r, source))?,
                    });
                }
            }
            receipt = Some(r);
        }
    }
    Ok(Captured {
        marker: Marker { core, continuity },
        origin,
        receipt,
    })
}

fn write(db: &Connection, key: &str, value: &impl Serialize) -> KnResult<()> {
    let raw = encode(value)?;
    db.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,raw]).map_err(map_sql_err)?;
    if setting(db, key)?.as_ref() != Some(&raw) {
        return Err(invalid("归零凭据写入失败"));
    }
    Ok(())
}
fn remove(db: &Connection, key: &str) -> KnResult<()> {
    db.execute("DELETE FROM settings WHERE key=?1", [key])
        .map_err(map_sql_err)?;
    if setting(db, key)?.is_some() {
        return Err(invalid("归零凭据退役失败"));
    }
    Ok(())
}
impl Captured {
    pub(crate) fn event(&self) -> &str {
        &self.marker.core.clear_id
    }
    pub(crate) fn persist(&self, db: &Connection) -> KnResult<()> {
        let event = self.event();
        if let Some(source) = &self.origin {
            write(db, &format!("clearOriginHash:{event}"), source)?;
        }
        write(db, &format!("clearMarker:{event}"), &self.marker)?;
        if let Some(old) = &self.marker.core.previous {
            if let Some(receipt) = &self.receipt {
                write(db, &format!("clearMarker:{old}"), receipt)?;
            }
            remove(db, &format!("clearOriginHash:{old}"))?;
        }
        remove(db, &format!("clearMarkerPending:{event}"))?;
        let prefix = format!("clearAfter:{event}:");
        db.execute(
            RELEASE,
            params![format!("{prefix}*"), prefix, self.marker.core.card_id],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }
}
