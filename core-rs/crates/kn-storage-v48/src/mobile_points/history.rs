//! 同桌面 reading-point-evidence 一致，摘要依赖结构体字段顺序。
use super::*;
use sha2::{Digest, Sha256};
#[derive(Serialize, Deserialize)]
struct Event {
    event: String,
    card: String,
    point: String,
    document: String,
    parent: Option<String>,
    value: Option<Point>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binding: Option<Value>,
}
#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    events: Vec<Event>,
    shown: Vec<String>,
    document: Option<String>,
}
fn sha(v: impl Serialize) -> KnResult<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&v).map_err(|_| invalid())?)
    ))
}
fn document(d: &Document) -> KnResult<String> {
    sha([&d[0].display, &d[1].display, &d[0].raw, &d[1].raw])
}
impl Event {
    fn hash(&self) -> KnResult<String> {
        sha((
            "point-v1",
            &self.card,
            &self.point,
            &self.document,
            &self.parent,
            &self.value,
        ))
    }
}
pub(super) fn record(
    db: &Connection,
    id: &str,
    old: (&Document, &[Point]),
    next: (&Document, &[Point]),
) -> KnResult<()> {
    let key = format!("syncPointHistoryV1:{id}");
    let prior = setting(db, &key)?;
    if prior.is_null() && old.1.is_empty() && next.1.is_empty() {
        return Ok(());
    }
    let mut l: Ledger = if prior.is_null() {
        Ledger::default()
    } else {
        serde_json::from_value(prior).map_err(|_| invalid())?
    };
    let before = document(old.0)?;
    if l.document.as_ref().is_some_and(|d| *d != before) {
        return Err(invalid());
    }
    let mut heads = std::collections::BTreeMap::new();
    let mut seen = HashSet::new();
    for (i, e) in l.events.iter().enumerate() {
        if e.card != id
            || e.event != e.hash()?
            || !seen.insert(&e.event)
            || e.value.as_ref().is_some_and(|p| p.id != e.point)
        {
            return Err(invalid());
        }
        if let Some(b) = &e.binding {
            let d = b["document"].as_str().ok_or_else(invalid)?;
            if b["checksum"] != sha(("point-document-v1", &e.event, d))? {
                return Err(invalid());
            }
        }
        if l.shown.contains(&e.event) && heads.insert(e.point.clone(), i).is_some() {
            return Err(invalid());
        }
    }
    if heads.len() != l.shown.len() {
        return Err(invalid());
    }
    let after = document(next.0)?;
    for (doc, points) in [(&before, old.1), (&after, next.1)] {
        let ids: std::collections::BTreeSet<_> = heads
            .keys()
            .cloned()
            .chain(points.iter().map(|p| p.id.clone()))
            .collect();
        for point in ids {
            let prev = heads.get(&point).map(|i| &l.events[*i]);
            let value = points.iter().find(|p| p.id == point).cloned();
            if prev.is_some_and(|e| e.value == value) {
                continue;
            }
            let mut e = Event {
                event: String::new(),
                card: id.into(),
                point: point.clone(),
                document: doc.clone(),
                parent: prev.map(|e| e.event.clone()),
                value,
                binding: None,
            };
            e.event = e.hash()?;
            if l.events.iter().any(|v| v.event == e.event) {
                return Err(invalid());
            }
            heads.insert(point, l.events.len());
            l.events.push(e);
        }
    }
    l.shown.clear();
    for i in heads.values() {
        let e = &mut l.events[*i];
        e.binding = if e.document == after {
            None
        } else {
            Some(json!({"document":after,"checksum":sha(("point-document-v1",&e.event,&after))?}))
        };
        l.shown.push(e.event.clone());
    }
    l.document = Some(after);
    let text = serde_json::to_string(&l).map_err(|_| invalid())?;
    if l.events.len() > 2048 || text.len() > 1024 * 1024 {
        return Err(invalid());
    }
    put(db, &key, &text)
}
