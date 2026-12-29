use super::*;
use crate::mobile_point_exchange::{plan_point_exchange_op, POINT_INVALID};
use serde_json::json;

fn node(kind: &str, content: &str, answer: &str, revision: i64) -> Value {
    json!({
        "kind": kind,
        "revision": revision,
        "content": content,
        "answer": answer,
        "documents": null,
    })
}

fn mark(id: &str, name: &str, section: &str) -> Value {
    json!({"id": id, "name": name, "section": section, "ranges": [{"start": 0, "end": 2}]})
}

fn args(
    incoming: Value,
    prior: Value,
    node: Value,
    raw: Value,
    apply: bool,
    protected: bool,
) -> Value {
    json!({
        "cardId": "c1",
        "incoming": incoming,
        "prior": prior,
        "node": node,
        "raw": raw,
        "confirmation": null,
        "apply": apply,
        "protectedCard": protected,
        "awaitingContent": false,
    })
}

#[test]
fn event_hash_matches_desktop_reference() -> KnResult<()> {
    let view = node_view(Some(&node("cloze", "front", "answer", 1))).ok_or_else(invalid)?;
    let doc = document_id(&view);
    assert_eq!(
        doc,
        "f12d815922a044004808a5669a40285ca3c5f1c526a133691d68460d507710bc"
    );
    let point = normalize(&mark("p1", "pt", "answer"), true)?;
    let event = make("c1", "p1", &doc, None, Some(&point));
    assert_eq!(
        event.event,
        "f15635d0748393e542878c3530d892087fd01eb184965a3feaec250326aae885"
    );
    assert_eq!(
        binding_of(&event.event, &doc).1,
        "2b0153466510f204e0790cd01347db728082f58d6598c4503806c9b94928b4f7"
    );
    Ok(())
}

#[test]
fn exchange_records_local_events_once_without_repeat_write() -> KnResult<()> {
    let raw = json!([mark("p1", "pt", "answer")]);
    let first = plan_exchange(&args(
        json!([]),
        Value::Null,
        node("cloze", "front", "answer", 1),
        raw.clone(),
        true,
        false,
    ))?;
    assert_eq!(first["applied"], json!([]));
    assert_eq!(first["deferred"], json!([]));
    assert_eq!(first["conflicts"], json!([]));
    assert_eq!(first["needsDocumentCheck"], json!(false));
    assert_eq!(first["points"], Value::Null);
    let ledger = first["ledger"].clone();
    assert_eq!(
        js_json_value(&ledger),
        r#"{"events":[{"event":"f15635d0748393e542878c3530d892087fd01eb184965a3feaec250326aae885","card":"c1","point":"p1","document":"f12d815922a044004808a5669a40285ca3c5f1c526a133691d68460d507710bc","parent":null,"value":{"id":"p1","name":"pt","section":"answer","ranges":[{"start":0,"end":2}]}}],"shown":["f15635d0748393e542878c3530d892087fd01eb184965a3feaec250326aae885"],"document":"f12d815922a044004808a5669a40285ca3c5f1c526a133691d68460d507710bc"}"#
    );
    assert_eq!(ledger["events"].as_array().map(Vec::len), Some(1));
    assert_eq!(ledger["shown"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        ledger["document"],
        json!("f12d815922a044004808a5669a40285ca3c5f1c526a133691d68460d507710bc")
    );
    let events = ledger["events"].clone();
    let remote = plan_exchange(&args(
        events,
        Value::Null,
        node("cloze", "front", "answer", 1),
        Value::Null,
        true,
        false,
    ))?;
    assert_eq!(remote["applied"], json!(["p1"]));
    assert_eq!(remote["points"]["value"], raw);
    assert_eq!(remote["ledger"]["events"].as_array().map(Vec::len), Some(1));
    let again = plan_exchange(&args(
        json!([]),
        remote["ledger"].clone(),
        node("cloze", "front", "answer", 1),
        raw,
        true,
        false,
    ))?;
    assert_eq!(again["applied"], json!([]));
    assert_eq!(again["points"], Value::Null);
    assert_eq!(again["ledger"], Value::Null);
    Ok(())
}

#[test]
fn exchange_defers_orphan_and_applies_after_parent_arrives() -> KnResult<()> {
    let view = node_view(Some(&node("cloze", "front", "answer", 1))).ok_or_else(invalid)?;
    let doc = document_id(&view);
    let old = normalize(&mark("p", "v1", "answer"), true)?;
    let renamed = normalize(&mark("p", "v2", "answer"), true)?;
    let first = make("c1", "p", &doc, None, Some(&old)).to_value();
    let parent = first["event"].as_str().unwrap_or_default();
    let second = make("c1", "p", &doc, Some(parent), Some(&renamed)).to_value();
    let deferred = plan_exchange(&args(
        json!([second]),
        Value::Null,
        node("cloze", "front", "answer", 1),
        Value::Null,
        true,
        false,
    ))?;
    assert_eq!(deferred["deferred"], json!(["p"]));
    assert_eq!(deferred["points"], Value::Null);
    let applied = plan_exchange(&args(
        json!([first]),
        deferred["ledger"].clone(),
        node("cloze", "front", "answer", 1),
        Value::Null,
        true,
        false,
    ))?;
    assert_eq!(applied["applied"], json!(["p"]));
    assert_eq!(applied["points"]["value"], json!([renamed.to_value()]));
    Ok(())
}

#[test]
fn exchange_keeps_conflicting_branches_sorted() -> KnResult<()> {
    let view = node_view(Some(&node("cloze", "front", "answer", 1))).ok_or_else(invalid)?;
    let doc = document_id(&view);
    let left = normalize(&mark("p", "left", "answer"), true)?;
    let right = normalize(&mark("p", "right", "answer"), true)?;
    let a = make("c1", "p", &doc, None, Some(&left)).to_value();
    let b = make("c1", "p", &doc, None, Some(&right)).to_value();
    let plan = plan_exchange(&args(
        json!([b, a]),
        Value::Null,
        node("cloze", "front", "answer", 1),
        Value::Null,
        true,
        false,
    ))?;
    let conflicts = plan["conflicts"].as_array().ok_or_else(invalid)?;
    assert_eq!(conflicts.len(), 1);
    let branches = conflicts[0].as_array().ok_or_else(invalid)?;
    assert_eq!(branches.len(), 2);
    let first = branches[0]["event"].as_str().unwrap_or_default();
    let second = branches[1]["event"].as_str().unwrap_or_default();
    assert!(first <= second);
    assert_eq!(plan["applied"], json!([]));
    assert_eq!(plan["points"], Value::Null);
    Ok(())
}

#[test]
fn exchange_rejects_tampering_and_invalid_input() -> KnResult<()> {
    let view = node_view(Some(&node("cloze", "front", "answer", 1))).ok_or_else(invalid)?;
    let doc = document_id(&view);
    let point = normalize(&mark("p", "v1", "answer"), true)?;
    let event = make("c1", "p", &doc, None, Some(&point)).to_value();
    let mut fake = event.clone();
    fake["value"] = mark("p", "fake", "answer");
    let error = plan_exchange(&args(
        json!([fake]),
        Value::Null,
        node("cloze", "front", "answer", 1),
        Value::Null,
        true,
        false,
    ))
    .err()
    .ok_or_else(invalid)?;
    assert!(error.to_string().ends_with(POINT_INVALID));
    let too_many = vec![event; 2049];
    assert!(plan_exchange(&args(
        json!(too_many),
        Value::Null,
        node("cloze", "front", "answer", 1),
        Value::Null,
        true,
        false,
    ))
    .is_err());
    Ok(())
}

#[test]
fn exchange_history_limit_uses_utf8_bytes() -> KnResult<()> {
    let view = node_view(Some(&node("cloze", "front", "answer", 1))).ok_or_else(invalid)?;
    let doc = document_id(&view);
    let name = "长".repeat(120);
    let mut events = Vec::with_capacity(MAX_EVENTS);
    for index in 0..MAX_EVENTS {
        let point = Point {
            id: format!("p{index}"),
            name: name.clone(),
            section: "answer".to_owned(),
            ranges: vec![(0, 2)],
        };
        events.push(make("c1", &point.id, &doc, None, Some(&point)).to_value());
    }
    let error = plan_exchange(&args(
        Value::Array(events),
        Value::Null,
        node("cloze", "front", "answer", 1),
        Value::Null,
        false,
        false,
    ))
    .err()
    .ok_or_else(invalid)?;
    assert!(error.to_string().ends_with("point-history-limit"));
    Ok(())
}

#[test]
fn exchange_waits_for_confirmation_or_matching_document() -> KnResult<()> {
    let raw = json!([mark("p1", "pt", "answer")]);
    let protected = plan_exchange(&args(
        json!([]),
        Value::Null,
        node("cloze", "front", "answer", 1),
        raw.clone(),
        true,
        true,
    ))?;
    assert_eq!(protected["needsDocumentCheck"], json!(true));
    assert_eq!(protected["applied"], json!([]));
    let mut prior = protected["ledger"].clone();
    prior["document"] = json!("0".repeat(64));
    let mismatch = plan_exchange(&args(
        json!([]),
        prior.clone(),
        node("cloze", "front", "answer", 1),
        raw.clone(),
        true,
        false,
    ))?;
    assert_eq!(mismatch["needsDocumentCheck"], json!(true));
    assert_eq!(mismatch["applied"], json!([]));
    let mut confirmed = args(
        json!([]),
        prior.clone(),
        node("cloze", "front", "answer", 2),
        raw.clone(),
        true,
        false,
    );
    confirmed["confirmation"] = json!({"revision": 2, "raw": raw});
    let ok = plan_exchange(&confirmed)?;
    assert_eq!(ok["needsDocumentCheck"], json!(false));
    confirmed["confirmation"] = json!({"revision": 1, "raw": raw});
    assert!(plan_exchange(&confirmed).is_err());
    Ok(())
}

#[test]
fn exchange_without_apply_only_exports_ledger() -> KnResult<()> {
    let raw = json!([mark("p1", "pt", "answer")]);
    let plan = plan_exchange(&args(
        json!([]),
        Value::Null,
        node("cloze", "front", "answer", 1),
        raw,
        false,
        false,
    ))?;
    assert_eq!(plan["applied"], json!([]));
    assert_eq!(plan["points"], Value::Null);
    assert_eq!(plan["events"].as_array().map(Vec::len), Some(1));
    assert!(plan["ledger"].is_object());
    assert!(plan_point_exchange_op("planPointExchange", &json!({})).is_some());
    Ok(())
}

#[test]
fn exchange_attaches_document_binding_for_unchanged_shown_point() -> KnResult<()> {
    let view = node_view(Some(&node("cloze", "front", "answer", 1))).ok_or_else(invalid)?;
    let doc = document_id(&view);
    let old_doc = "0".repeat(64);
    let point = normalize(&mark("p1", "pt", "answer"), true)?;
    let event = make("c1", "p1", &old_doc, None, Some(&point)).to_value();
    let prior = json!({
        "events": [event],
        "shown": [event["event"]],
        "document": doc,
    });
    let plan = plan_exchange(&args(
        json!([]),
        prior,
        node("cloze", "front", "answer", 1),
        json!([point.to_value()]),
        true,
        false,
    ))?;
    assert_eq!(plan["applied"], json!([]));
    assert_eq!(plan["points"], Value::Null);
    let events = plan["events"].as_array().ok_or_else(invalid)?;
    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0]["event"],
        json!("2bd38e6d49b982fc07790eae697c4be10da46092a5ad2bf724172da3fea559c5")
    );
    assert_eq!(events[0]["binding"]["document"], json!(doc));
    assert_eq!(
        events[0]["binding"]["checksum"],
        json!("efbf8fd0858f8e24bc51db88ac2ea819f71ad04728efd8ac2f7a8cb7281649e0")
    );
    Ok(())
}
