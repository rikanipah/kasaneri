//! 清除凭据纯计划：校验旧凭据、复算摘要与续代链接（对齐 clear-exchange.ts）。
use super::common::{encode, invalid, obj, sha, truthy};
use kn_kernel::KnResult;
use serde_json::{json, Value};
pub(super) fn valid_card(id: &str) -> bool {
    !id.trim().is_empty() && id.encode_utf16().count() <= 256
}
pub(super) fn valid_event(s: &str) -> bool {
    s.len() == 42
        && s.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("clear:"))
        && s.get(6..).is_some_and(|r| uuid::Uuid::parse_str(r).is_ok())
}
pub(super) fn valid_time(at: i64) -> bool {
    (1..=253402207200000).contains(&at)
}
pub(super) fn is_digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
#[derive(Clone)]
pub(super) struct Marker {
    pub(super) card_id: String,
    pub(super) clear_id: String,
    pub(super) previous: Option<String>,
    pub(super) at: i64,
    pub(super) digest: String,
    pub(super) review_count: usize,
    pub(super) reset_priority: Option<i64>,
    pub(super) continuity: Option<(String, String)>,
}
pub(super) struct Base {
    identity: Value,
    ledger: Value,
    reviews: Vec<(String, i64, i64, Option<i64>)>,
    unresolved: bool,
}
pub(super) fn canon_obj(v: &Value, keys: &[&str]) -> Value {
    obj(keys
        .iter()
        .map(|k| (*k, v.get(*k).cloned().unwrap_or(Value::Null)))
        .collect())
}
pub(super) fn parse_base(v: &Value) -> KnResult<Base> {
    let bad = || invalid("清除基线无效");
    let identity = canon_obj(
        &v["identity"],
        &["kind", "priority", "review", "push", "deck", "held"],
    );
    let ledger: Vec<Value> = v["ledger"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .map(|r| {
            canon_obj(
                r,
                &["kind", "event_id", "reviewed_at", "action", "undone_at"],
            )
        })
        .collect();
    let mut reviews = Vec::new();
    for row in v["reviews"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let event = row["event"].as_str().ok_or_else(bad)?.to_owned();
        let at = row["at"].as_i64().ok_or_else(bad)?;
        let rating = row["rating"].as_i64().ok_or_else(bad)?;
        reviews.push((event, at, rating, row.get("undone").and_then(Value::as_i64)));
    }
    Ok(Base {
        identity,
        ledger: Value::Array(ledger),
        reviews,
        unresolved: truthy(&v["unresolved"]),
    })
}
pub(super) fn core_value(m: &Marker) -> Value {
    let mut pairs = vec![
        ("cardId", json!(m.card_id)),
        ("clearId", json!(m.clear_id)),
        ("previous", json!(m.previous)),
        ("at", json!(m.at)),
        ("digest", json!(m.digest)),
        ("reviewCount", json!(m.review_count)),
    ];
    if let Some(p) = m.reset_priority {
        pairs.push(("resetPriority", json!(p)));
    }
    obj(pairs)
}
pub(super) fn marker_value(m: &Marker) -> Value {
    let mut v = core_value(m);
    if let Some((receipt, proof)) = &m.continuity {
        v["continuity"] = json!({"receipt": receipt, "proof": proof});
    }
    v
}
pub(super) fn hash_core(m: &Marker) -> KnResult<String> {
    Ok(sha(&encode(&core_value(m))?))
}
/// 对齐 `fingerprint`：身份与台账按字段顺序编码，评分按事件 UTF-16 排序。
pub(super) fn fingerprint(m: &Marker, base: &Base) -> KnResult<String> {
    let mut text = encode(&json!([
        m.card_id,
        m.clear_id,
        m.previous,
        m.at,
        m.review_count,
        base.identity,
        base.ledger
    ]))?;
    if let Some(p) = m.reset_priority {
        text.push_str(&encode(&json!(["priority", p]))?);
    }
    let mut rows: Vec<_> = base.reviews.iter().take(m.review_count).collect();
    rows.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    for r in rows {
        text.push_str(&encode(&json!([r.0, r.1, r.2, r.3]))?);
    }
    Ok(sha(&text))
}
pub(super) fn json_value_of(v: &Value) -> Value {
    match v {
        Value::String(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| v.clone()),
        other => other.clone(),
    }
}
pub(super) fn parse_marker(input: &Value) -> Option<Marker> {
    let parsed = json_value_of(input);
    let o = parsed.as_object()?;
    if !o.contains_key("previous")
        || ["resetPriority", "continuity"]
            .iter()
            .any(|k| o.get(*k).is_some_and(Value::is_null))
    {
        return None;
    }
    let card_id = o.get("cardId")?.as_str()?.to_owned();
    let clear_id = o.get("clearId")?.as_str()?.to_owned();
    let at = o.get("at")?.as_i64()?;
    let digest = o.get("digest")?.as_str()?.to_owned();
    let review_count = o.get("reviewCount")?.as_i64()?;
    if !valid_card(&card_id)
        || !valid_event(&clear_id)
        || !valid_time(at)
        || !is_digest(&digest)
        || !(0..=9_007_199_254_740_991).contains(&review_count)
    {
        return None;
    }
    let previous = match o.get("previous")? {
        Value::Null => None,
        Value::String(s) if valid_event(s) && s != &clear_id => Some(s.clone()),
        _ => return None,
    };
    let reset_priority = o
        .get("resetPriority")
        .and_then(Value::as_i64)
        .filter(|p| (1..=10).contains(p));
    if o.get("resetPriority").is_some() && reset_priority.is_none() {
        return None;
    }
    let reset_priority = reset_priority.filter(|p| *p != 5);
    let continuity = match o.get("continuity") {
        None => None,
        Some(v) => {
            let (r, p) = (v.get("receipt")?.as_str()?, v.get("proof")?.as_str()?);
            if previous.is_none() || review_count != 0 || !is_digest(r) || !is_digest(p) {
                return None;
            }
            Some((r.to_owned(), p.to_owned()))
        }
    };
    Some(Marker {
        card_id,
        clear_id,
        previous,
        at,
        digest,
        review_count: review_count as usize,
        reset_priority,
        continuity,
    })
}
pub(super) fn prior_info(raw: Option<&Value>) -> Option<Marker> {
    parse_marker(&json_value_of(raw.filter(|v| !v.is_null())?))
}
pub(super) fn capture_marker(
    id: &str,
    now: i64,
    priority: i64,
    clear_id: String,
    previous: Option<String>,
    base: &Base,
    prior: (Option<&Value>, Option<&str>),
) -> KnResult<(Marker, Option<String>)> {
    let (prior_raw, prior_origin) = prior;
    let mut m = Marker {
        card_id: id.to_owned(),
        clear_id,
        previous: previous.clone(),
        at: now,
        digest: String::new(),
        review_count: base.reviews.len(),
        reset_priority: (priority != 5).then_some(priority),
        continuity: None,
    };
    m.digest = fingerprint(&m, base)?;
    let mut origin = None;
    let eligible = !base.unresolved
        && base.identity["kind"] == "cloze"
        && base.identity["review"].as_i64() == Some(1)
        && base.identity["push"].as_i64() == Some(0)
        && base.identity["held"].as_i64() == Some(0);
    if eligible && m.previous.is_none() {
        let om = Marker {
            at: 0,
            digest: String::new(),
            reset_priority: None,
            ..m.clone()
        };
        origin = Some(fingerprint(&om, base)?);
    } else if eligible
        && base.reviews.is_empty()
        && base.ledger.as_array().is_none_or(|a| a.is_empty())
    {
        if let (Some(prior), Some(oh)) =
            (prior_info(prior_raw), prior_origin.filter(|s| is_digest(s)))
        {
            let prev = m.previous.clone().unwrap_or_default();
            if base.identity["priority"].as_i64() == Some(prior.reset_priority.unwrap_or(5))
                && prior.card_id == id
                && prior.clear_id == prev
                && prior.previous.is_none()
            {
                let receipt = hash_core(&prior)?;
                let proof = sha(&encode(&json!([core_value(&m), receipt, oh]))?);
                m.continuity = Some((receipt, proof));
            }
        }
    }
    Ok((m, origin))
}
pub(super) fn prior_receipt(
    previous: Option<&str>,
    prior_raw: Option<&Value>,
    continuity: Option<&str>,
) -> KnResult<Option<Value>> {
    if previous.is_none() {
        return Ok(None);
    }
    if let Some(prior) = prior_info(prior_raw) {
        return Ok(Some(Value::String(hash_core(&prior)?)));
    }
    if prior_raw.is_some_and(truthy) {
        let parsed = json_value_of(prior_raw.unwrap_or(&Value::Null));
        return Ok(Some(Value::String(sha(&encode(&parsed)?))));
    }
    Ok(continuity.map(|s| Value::String(s.to_owned())))
}
