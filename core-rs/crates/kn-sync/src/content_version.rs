//! 内容版本纯函数核心（无 IO、无 unsafe、不 panic），与 TS 版本算法逐字节对齐。
//! - `content_version_json({nodeId, parents, value, createdAt?})` → `{id, nodeId, parents, value, createdAt?}`；
//! - `content_version_candidates_json({nodeId, parents, value})` → `{candidates: [含 ranges, 不含 ranges]}`；
//!
//! 版本 ID = `sha256(JSON.stringify(['ir-card-content-v1', nodeId, 去重排序 parents, normalizedValue]))`；
//! 字符串按 JS UTF-16 码元排序；非法输入返回 `KnError::InvalidInput`。
#[cfg(test)]
#[path = "content_version_tests.rs"]
mod tests;
use kn_kernel::{KnError, KnResult};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

type Obj = Map<String, Value>;
const MAX_SAFE: i64 = 9_007_199_254_740_991;
const SAFE_BOUND: f64 = 9_007_199_254_740_992.0;
const MAX_DATE: i64 = 8_640_000_000_000_000;
const TWO_DAYS: i64 = 172_800_000;
const CONTENT_KEYS: &str = "kind parentId sourceId title content answer anchor position priority priorityScale todoAdjustment todoStart kindTransition";
const ANCHOR_KEYS: &str = "quote prefix suffix start section highlight ranges stamp nodeId";
const ADJUSTMENT_KEYS: &str = "event digest at priority anchor progress due";
const ORIGIN_KEYS: &str = "read later sort paused pending";
const TRANSITION_KEYS: &str = "event before after due reverse origin checksum";
const TODO_START_KEYS: &str = "due origin checksum";

macro_rules! map {
    ($($key:expr => $value:expr),* $(,)?) => {{
        let mut m = Map::new();
        $(m.insert($key.to_string(), $value);)*
        m
    }};
}
macro_rules! checks {
    ($($cond:expr => $msg:expr),* $(,)?) => {
        $(if !$cond { return Err(invalid($msg)); })*
    };
}

fn invalid(message: impl Into<String>) -> KnError {
    KnError::InvalidInput(message.into())
}
fn sha256_hex(t: &str) -> String {
    Sha256::digest(t.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn quote(t: &str) -> KnResult<String> {
    serde_json::to_string(t).map_err(|e| KnError::Serialization(e.to_string()))
}
fn s(t: &str) -> Value {
    Value::String(t.to_string())
}
fn child<'a>(o: &'a Obj, k: &str) -> &'a Value {
    o.get(k).unwrap_or(&Value::Null)
}
fn str_at<'a>(o: &'a Obj, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}
fn int_at(o: &Obj, k: &str) -> Option<i64> {
    o.get(k).and_then(safe_int)
}
fn sf(o: &Obj, k: &str) -> Value {
    s(str_at(o, k).unwrap_or(""))
}
fn nf(o: &Obj, k: &str) -> Value {
    n(child(o, k))
}
fn str_array(items: &[String]) -> Value {
    Value::Array(items.iter().map(|x| s(x)).collect())
}
fn n(v: &Value) -> Value {
    let Some(x) = v.as_number() else {
        return Value::Null;
    };
    let f = x
        .as_f64()
        .filter(|f| x.is_f64() && f.fract() == 0.0 && f.abs() < SAFE_BOUND);
    Value::Number(f.map_or_else(|| x.clone(), |f| Number::from(f as i64)))
}
fn safe_int(value: &Value) -> Option<i64> {
    let num = value.as_number()?;
    let int = num
        .as_i64()
        .or_else(|| num.as_u64().and_then(|u| i64::try_from(u).ok()));
    if let Some(i) = int {
        return (i.abs() <= MAX_SAFE).then_some(i);
    }
    let f = num.as_f64()?;
    (f.fract() == 0.0 && f.abs() < SAFE_BOUND).then_some(f as i64)
}

/// 按 ECMAScript Number::toString 输出数字，保证 `JSON.stringify` 逐字节一致。
fn js_number(n: &Number) -> String {
    let int = n
        .as_i64()
        .or_else(|| n.as_u64().and_then(|u| i64::try_from(u).ok()));
    if let Some(i) = int {
        return i.to_string();
    }
    let f = n.as_f64().unwrap_or(0.0);
    if !f.is_finite() || f == 0.0 {
        return "0".to_string();
    }
    let abs = f.abs();
    let body = if (1e-6..1e21).contains(&abs) {
        format!("{abs}")
    } else if abs < 1e-6 {
        format!("{abs:e}")
    } else {
        format!("{abs:e}").replace('e', "e+")
    };
    let sign = if f < 0.0 { "-" } else { "" };
    format!("{sign}{body}")
}

fn canonical_json(value: &Value) -> KnResult<String> {
    fn join(parts: impl Iterator<Item = KnResult<String>>) -> KnResult<String> {
        Ok(parts.collect::<KnResult<Vec<_>>>()?.join(","))
    }
    match value {
        Value::Null => Ok("null".to_string()),
        Value::Bool(b) => Ok(b.to_string()),
        Value::Number(n) => Ok(js_number(n)),
        Value::String(t) => quote(t),
        Value::Array(items) => Ok(format!("[{}]", join(items.iter().map(canonical_json))?)),
        Value::Object(map) => {
            let parts = map
                .iter()
                .map(|(k, v)| Ok(format!("{}:{}", quote(k)?, canonical_json(v)?)));
            Ok(format!("{{{}}}", join(parts)?))
        }
    }
}

fn obj_of<'a>(v: &'a Value, ctx: &str) -> KnResult<&'a Obj> {
    let o = v.as_object();
    o.ok_or_else(|| invalid(format!("{ctx} 必须为对象")))
}

fn check_keys(o: &Obj, allowed: &str, ctx: &str) -> KnResult<()> {
    let known = |k: &String| allowed.split_whitespace().any(|a| a == k);
    match o.keys().find(|k| !known(k)) {
        Some(k) => Err(invalid(format!("{ctx} 含未知字段：{k}"))),
        None => Ok(()),
    }
}
fn validate_origin(v: &Value, read_max: f64, ctx: &str) -> KnResult<()> {
    let o = obj_of(v, ctx)?;
    check_keys(o, ORIGIN_KEYS, ctx)?;
    let range = |k: &str, lo: i64, hi: i64| int_at(o, k).is_some_and(|x| (lo..=hi).contains(&x));
    checks!(
        o.get("paused").and_then(Value::as_bool) == Some(false) => format!("{ctx} 非法"),
        o.get("read").and_then(Value::as_f64).is_some_and(|r| (1.0..=read_max).contains(&r)) => format!("{ctx} 非法"),
        range("later", 1, 36500) && range("sort", 1, 36500) => format!("{ctx} 非法"),
        o.get("pending").is_none_or(|_| range("pending", 1, 3650)) => format!("{ctx} 非法"),
    );
    Ok(())
}

fn validate_anchor(v: &Value) -> KnResult<()> {
    if v.is_null() {
        return Ok(());
    }
    let o = obj_of(v, "anchor")?;
    check_keys(o, ANCHOR_KEYS, "anchor")?;
    checks!(
        ["quote", "prefix", "suffix"].iter().all(|k| o.get(*k).is_some_and(Value::is_string)) => "anchor 字段非法",
        o.get("start").is_none_or(|x| safe_int(x).is_some()) && o.get("stamp").is_none_or(Value::is_string) => "anchor 字段非法",
        o.get("section").is_none_or(|x| matches!(x.as_str(), Some("question" | "answer"))) => "anchor 字段非法",
        o.get("highlight").is_none_or(|x| matches!(x.as_str(), Some("extract" | "cloze" | "topic"))) => "anchor 字段非法",
    );
    if let Some(ranges) = o.get("ranges") {
        let arr = ranges.as_array();
        let items = arr.ok_or_else(|| invalid("ranges 必须为数组"))?;
        let valid = |item: &Value| {
            item.as_object().is_some_and(|r| check_keys(r, "start end", "range").is_ok()
                && matches!((int_at(r, "start"), int_at(r, "end")), (Some(a), Some(b)) if a >= 0 && b >= a))
        };
        checks!(items.iter().all(valid) => "range 区间非法");
    }
    Ok(())
}

fn validate_adjustment(c: &Obj) -> KnResult<()> {
    let o = obj_of(child(c, "todoAdjustment"), "todoAdjustment")?;
    check_keys(o, ADJUSTMENT_KEYS, "todoAdjustment")?;
    let event = str_at(o, "event").unwrap_or_default();
    let priority = c.get("priority").and_then(Value::as_f64);
    checks!(
        str_at(c, "kind") != Some("folder") && str_at(c, "priorityScale") == Some("ascending-v1") => "todoAdjustment 非法",
        (1..=512).contains(&event.encode_utf16().count()) && str_at(o, "digest").is_some_and(|t| t.len() == 64 && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) => "todoAdjustment 摘要非法",
        priority.is_some() && priority == o.get("priority").and_then(Value::as_f64) => "todoAdjustment 优先度不一致",
    );
    let times = (int_at(o, "at"), int_at(o, "anchor"), int_at(o, "due"));
    let (Some(at), Some(anchor), Some(due)) = times else {
        return Err(invalid("todoAdjustment 时间字段非法"));
    };
    checks!(
        at > 0 && anchor >= at && due >= anchor.saturating_sub(TWO_DAYS) && due <= MAX_DATE => "todoAdjustment 时间非法",
        o.get("progress").and_then(Value::as_f64).is_some_and(|p| (0.0..=1.0).contains(&p)) => "todoAdjustment 进度非法",
    );
    Ok(())
}

fn validate_transition(c: &Obj, kind: &str) -> KnResult<()> {
    let o = obj_of(child(c, "kindTransition"), "kindTransition")?;
    check_keys(o, TRANSITION_KEYS, "kindTransition")?;
    checks!(
        kind != "folder" && str_at(c, "priorityScale") == Some("ascending-v1") => "kindTransition 非法",
        ["before", "after"].iter().all(|k| str_at(o, k).is_some_and(|t| t.len() == 64 && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))) => "kindTransition 哈希非法",
        o.get("reverse").and_then(Value::as_bool) == Some(kind == "cloze") => "kindTransition reverse 非法",
        str_at(o, "event").is_some_and(|t| t.len() == 36 && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')) => "kindTransition 事件非法",
        int_at(o, "due").is_some_and(|d| d.abs() <= MAX_DATE) && o.get("checksum").is_none_or(Value::is_string) => "kindTransition 字段非法",
    );
    validate_origin(child(o, "origin"), 36500.0, "kindTransition.origin")
}

fn validate_todo_start(c: &Obj, kind: &str) -> KnResult<()> {
    let o = obj_of(child(c, "todoStart"), "todoStart")?;
    check_keys(o, TODO_START_KEYS, "todoStart")?;
    checks!(
        kind != "folder" && str_at(c, "priorityScale") == Some("ascending-v1") => "todoStart 非法",
        int_at(o, "due").is_some_and(|d| d.abs() <= MAX_DATE) && o.get("checksum").is_none_or(Value::is_string) => "todoStart 字段非法",
    );
    validate_origin(child(o, "origin"), 3650.0, "todoStart.origin")
}

fn is_int_value(v: &Value) -> bool {
    v.as_number()
        .is_some_and(|x| x.is_i64() || x.is_u64() || x.as_f64().is_some_and(|f| f.fract() == 0.0))
}
fn validate_content(v: &Value) -> KnResult<()> {
    if v.is_null() {
        return Ok(());
    }
    let o = obj_of(v, "value")?;
    check_keys(o, CONTENT_KEYS, "value")?;
    let kind = str_at(o, "kind").unwrap_or_default();
    let scale = o.get("priorityScale");
    let priority_ok = match (scale, o.get("priority")) {
        (_, None) => false,
        (Some(_), Some(p)) => {
            is_int_value(p) && p.as_f64().is_some_and(|x| (0.0..=10.0).contains(&x))
        }
        (None, Some(p)) => p.is_null() || is_int_value(p),
    };
    checks!(
        matches!(kind, "folder" | "topic" | "material" | "cloze") => "value.kind 非法",
        ["parentId", "sourceId"].iter().all(|k| matches!(o.get(*k), Some(Value::Null)) || o.get(*k).and_then(Value::as_str).is_some_and(|t| !t.is_empty())) && ["title", "content", "answer"].iter().all(|k| o.get(*k).is_some_and(Value::is_string)) => "value 文本或标识非法",
        o.get("position").and_then(safe_int).is_some() && scale.is_none_or(|x| x.as_str() == Some("ascending-v1")) => "value 刻度非法",
        priority_ok && o.contains_key("anchor") => "value 优先度或锚点非法",
    );
    validate_anchor(child(o, "anchor"))?;
    o.get("todoAdjustment")
        .map_or(Ok(()), |_| validate_adjustment(o))?;
    o.get("kindTransition")
        .map_or(Ok(()), |_| validate_transition(o, kind))?;
    o.get("todoStart")
        .map_or(Ok(()), |_| validate_todo_start(o, kind))?;
    Ok(())
}

fn origin_value(v: &Value) -> Value {
    let Some(o) = v.as_object() else {
        return Value::Null;
    };
    let conv =
        |(k, x): (&String, &Value)| (k.clone(), if x.is_number() { n(x) } else { x.clone() });
    Value::Object(o.iter().map(conv).collect())
}

fn range_out(value: &Value) -> Value {
    let o = value.as_object();
    let get = |k: &str| o.and_then(|m| m.get(k)).map_or(Value::Null, n);
    Value::Object(map! { "start" => get("start"), "end" => get("end") })
}

fn sanitize_anchor(v: &Value) -> KnResult<Value> {
    let o = obj_of(v, "anchor")?;
    let mut m = map! { "quote" => sf(o, "quote"), "prefix" => sf(o, "prefix"), "suffix" => sf(o, "suffix") };
    let get = |k: &str| if k == "start" { nf(o, k) } else { sf(o, k) };
    for k in ["start", "section", "highlight"] {
        if o.contains_key(k) {
            m.insert(k.to_string(), get(k));
        }
    }
    let ranges = o
        .get("ranges")
        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()));
    if let Some(Value::Array(list)) = ranges {
        m.insert(
            "ranges".to_string(),
            Value::Array(list.iter().map(range_out).collect()),
        );
    }
    let stamp = o
        .get("stamp")
        .filter(|v| v.as_str().is_some_and(|t| !t.is_empty()));
    if let Some(Value::String(t)) = stamp {
        m.insert("stamp".to_string(), s(t));
    }
    Ok(Value::Object(m))
}

fn canonical_adjustment(v: &Value) -> KnResult<Value> {
    let o = obj_of(v, "todoAdjustment")?;
    let m = map! {
        "event" => sf(o, "event"), "digest" => sf(o, "digest"), "at" => nf(o, "at"),
        "priority" => nf(o, "priority"), "anchor" => nf(o, "anchor"),
        "progress" => nf(o, "progress"), "due" => nf(o, "due"),
    };
    Ok(Value::Object(m))
}

fn sanitize_content(v: &Value) -> KnResult<Value> {
    if v.is_null() {
        return Ok(Value::Null);
    }
    let o = obj_of(v, "value")?;
    let anchor = match o.get("anchor") {
        Some(x) if !x.is_null() => sanitize_anchor(x)?,
        _ => Value::Null,
    };
    let nullable = |k: &str| o.get(k).and_then(Value::as_str).map_or(Value::Null, s);
    let mut m = map! {
        "kind" => sf(o, "kind"), "parentId" => nullable("parentId"), "sourceId" => nullable("sourceId"),
        "title" => sf(o, "title"), "content" => sf(o, "content"), "answer" => sf(o, "answer"),
        "position" => nf(o, "position"), "priority" => nf(o, "priority"),
    };
    let adj = o.get("todoAdjustment").map(canonical_adjustment);
    let adj = adj.transpose()?;
    m.extend(adj.map(|v| ("todoAdjustment".to_string(), v)));
    let scale = o.contains_key("priorityScale");
    m.extend(scale.then(|| ("priorityScale".to_string(), sf(o, "priorityScale"))));
    m.insert("anchor".to_string(), anchor);
    Ok(Value::Object(m))
}

fn normalize_content(value: &Value, with_ranges: bool) -> KnResult<Value> {
    let content = sanitize_content(value)?;
    let Value::Object(mut out) = content else {
        return Ok(content);
    };
    let Some(Value::Object(anchor)) = out.get("anchor").cloned() else {
        return Ok(Value::Object(out));
    };
    let keep = ["quote", "prefix", "suffix", "start", "section", "highlight"];
    let non_empty = |v: &Value| v.as_array().is_some_and(|a| !a.is_empty());
    let pick = |(k, v): &(String, Value)| {
        keep.contains(&k.as_str()) || (with_ranges && k == "ranges" && non_empty(v))
    };
    let core: Map<String, Value> = anchor.into_iter().filter(pick).collect();
    out.insert("anchor".to_string(), Value::Object(core));
    Ok(Value::Object(out))
}

fn version_id(node: &str, parents: &[String], value: &Value, ranges: bool) -> KnResult<String> {
    let norm = normalize_content(value, ranges)?;
    let payload = Value::Array(vec![
        s("ir-card-content-v1"),
        s(node),
        str_array(parents),
        norm,
    ]);
    Ok(sha256_hex(&canonical_json(&payload)?))
}

fn bind_transition(id: &str, edge: &Value) -> KnResult<Value> {
    let o = obj_of(edge, "kindTransition")?;
    let reverse = o.get("reverse").and_then(Value::as_bool).unwrap_or(false);
    let mut data = map! {
        "event" => sf(o, "event"), "before" => sf(o, "before"), "after" => sf(o, "after"),
        "due" => nf(o, "due"), "reverse" => Value::Bool(reverse), "origin" => origin_value(child(o, "origin")),
    };
    let payload = Value::Array(vec![s("kind-v1"), s(id), Value::Object(data.clone())]);
    let checksum = sha256_hex(&canonical_json(&payload)?);
    data.insert("checksum".to_string(), s(&checksum));
    Ok(Value::Object(data))
}

fn bind_todo_start(id: &str, seed: &Value) -> KnResult<Value> {
    let o = obj_of(seed, "todoStart")?;
    let due = nf(o, "due");
    let origin = origin_value(child(o, "origin"));
    let payload = Value::Array(vec![s("todo-start-v1"), s(id), due.clone(), origin.clone()]);
    let checksum = sha256_hex(&canonical_json(&payload)?);
    let out = map! { "due" => due, "origin" => origin, "checksum" => s(&checksum) };
    Ok(Value::Object(out))
}

fn parse_node_id(o: &Obj) -> KnResult<String> {
    let id = str_at(o, "nodeId").filter(|t| !t.is_empty());
    id.map(str::to_string).ok_or_else(|| invalid("nodeId 非法"))
}

fn parse_parents(o: &Obj, ctx: &str) -> KnResult<Vec<String>> {
    let items = o.get("parents").and_then(Value::as_array);
    let items = items.ok_or_else(|| invalid(format!("{ctx}.parents 必须为数组")))?;
    let bad = || invalid(format!("{ctx}.parents 元素非法"));
    let mut out = Vec::new();
    for item in items {
        let text = item.as_str().filter(|t| !t.is_empty());
        out.push(text.ok_or_else(bad)?.to_string());
    }
    Ok(out)
}

fn parse_created_at(o: &Obj, ctx: &str) -> KnResult<Option<i64>> {
    let Some(v) = o.get("createdAt") else {
        return Ok(None);
    };
    let bad = || invalid(format!("{ctx}.createdAt 非法"));
    safe_int(v).filter(|c| *c >= 0).map(Some).ok_or_else(bad)
}

fn push_unique(list: &mut Vec<String>, item: &str) {
    if !list.iter().any(|x| x == item) {
        list.push(item.to_string());
    }
}

fn order_parents(parents: &[String]) -> Vec<String> {
    let mut ordered: Vec<String> = Vec::new();
    parents.iter().for_each(|p| push_unique(&mut ordered, p));
    ordered.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ordered
}

/// 生成内容版本：入参 `{nodeId, parents, value, createdAt?}`，输出 `{id, nodeId, parents, value, createdAt?}`。
pub fn content_version_json(args: &Value) -> KnResult<Value> {
    let obj = obj_of(args, "入参")?;
    check_keys(obj, "nodeId parents value createdAt", "入参")?;
    let node = parse_node_id(obj)?;
    let parents = parse_parents(obj, "入参")?;
    let value = obj.get("value").ok_or_else(|| invalid("缺少 value"))?;
    validate_content(value)?;
    let created = parse_created_at(obj, "入参")?;
    let ordered = order_parents(&parents);
    let id = version_id(&node, &ordered, value, true)?;
    let mut content = sanitize_content(value)?;
    if let (Value::Object(m), Some(edge)) = (&mut content, value.get("kindTransition")) {
        m.insert("kindTransition".to_string(), bind_transition(&id, edge)?);
    }
    if let (Value::Object(m), Some(seed)) = (&mut content, value.get("todoStart")) {
        m.insert("todoStart".to_string(), bind_todo_start(&id, seed)?);
    }
    let mut result = map! { "id" => s(&id), "nodeId" => s(&node), "parents" => str_array(&ordered), "value" => content };
    if let Some(c) = created {
        result.insert("createdAt".to_string(), Value::Number(Number::from(c)));
    }
    Ok(Value::Object(result))
}

/// 计算候选版本号：含 ranges 与不含 ranges 两种哈希（相同则去重），输出 `{candidates: [...]}`。
pub fn content_version_candidates_json(args: &Value) -> KnResult<Value> {
    let obj = obj_of(args, "入参")?;
    check_keys(obj, "nodeId parents value", "入参")?;
    let node = parse_node_id(obj)?;
    let parents = parse_parents(obj, "入参")?;
    let value = obj.get("value").ok_or_else(|| invalid("缺少 value"))?;
    validate_content(value)?;
    let ordered = order_parents(&parents);
    let with_ranges = version_id(&node, &ordered, value, true)?;
    let without_ranges = version_id(&node, &ordered, value, false)?;
    let mut list = vec![with_ranges];
    list.extend((!list.contains(&without_ranges)).then_some(without_ranges));
    Ok(Value::Object(map! { "candidates" => str_array(&list) }))
}

/// 检查版本图：入参 `{nodeId, rows: [{id, nodeId, parents, createdAt?}]}`，输出 `{missing, headIds}`。
pub fn inspect_version_graph_json(args: &Value) -> KnResult<Value> {
    let obj = obj_of(args, "入参")?;
    check_keys(obj, "nodeId rows", "入参")?;
    let node = parse_node_id(obj)?;
    let rows = child(obj, "rows").as_array();
    let rows = rows.ok_or_else(|| invalid("rows 必须为数组"))?;
    let (mut known, mut superseded) = (Vec::<String>::new(), Vec::<String>::new());
    for (index, row) in rows.iter().enumerate() {
        let ctx = format!("rows[{index}]");
        let r = obj_of(row, &ctx)?;
        check_keys(r, "id nodeId parents createdAt", &ctx)?;
        let id = str_at(r, "id").filter(|t| !t.is_empty());
        let id = id.ok_or_else(|| invalid(format!("{ctx}.id 非法")))?;
        checks!(str_at(r, "nodeId") == Some(node.as_str()) => format!("{ctx}.nodeId 与 nodeId 不一致"));
        let parents = parse_parents(r, &ctx)?;
        parse_created_at(r, &ctx)?;
        push_unique(&mut known, id);
        parents.iter().for_each(|p| push_unique(&mut superseded, p));
    }
    let absent = |id: &String| !known.contains(id);
    let mut missing: Vec<String> = superseded.iter().filter(|id| absent(id)).cloned().collect();
    let head = |id: &String| !superseded.contains(id);
    let mut heads: Vec<String> = known.iter().filter(|id| head(id)).cloned().collect();
    missing.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    heads.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let out = map! { "missing" => str_array(&missing), "headIds" => str_array(&heads) };
    Ok(Value::Object(out))
}
