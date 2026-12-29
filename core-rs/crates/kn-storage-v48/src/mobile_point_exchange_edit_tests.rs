use super::*;
use crate::mobile_point_exchange::{make, Point};
use serde_json::json;

fn docs(content: &str, answer: &str) -> Value {
    json!({
        "content": {"text": content, "objects": []},
        "answer": {"text": answer, "objects": []},
    })
}

fn point(id: &str, name: &str, section: &str, start: i64, end: i64) -> Point {
    Point {
        id: id.to_owned(),
        name: name.to_owned(),
        section: section.to_owned(),
        ranges: vec![(start, end)],
    }
}

#[test]
fn edit_plan_replaces_old_shown_version_with_unique_successor() -> KnResult<()> {
    let node = json!({
        "kind": "cloze", "content": "front", "answer": "answer", "revision": 1, "documents": null,
    });
    let view = node_view(Some(&node)).ok_or_else(invalid)?;
    let node_doc = document_id(&view);
    let destination = docs("front", "answer");
    let dest_doc = sha_json(&json!(["front", "answer", "front", "answer"]));
    let old = point("p1", "v1", "question", 0, 2);
    let next = point("p1", "v2", "question", 0, 2);
    let first = make("c1", "p1", &node_doc, None, Some(&old)).to_value();
    let parent = first["event"].as_str().unwrap_or_default();
    let second = make("c1", "p1", &dest_doc, Some(parent), Some(&next)).to_value();
    let history = json!({
        "events": [first, second],
        "shown": [parent],
        "document": node_doc,
    });
    let plan = plan_point_edit(&json!({
        "node": node,
        "history": history,
        "raw": [old.to_value()],
        "target": {"kind": "cloze", "content": "front", "answer": "answer"},
        "source": docs("front", "answer"),
        "destination": destination,
    }))?;
    assert_eq!(plan["planned"], json!(true));
    assert_eq!(plan["value"], json!([next.to_value()]));
    let shown = plan["history"]["shown"].as_array().ok_or_else(invalid)?;
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0], json!(second["event"]));
    Ok(())
}

#[test]
fn edit_plan_rejects_kind_mismatch_and_changed_points() -> KnResult<()> {
    let node = json!({
        "kind": "cloze", "content": "front", "answer": "answer", "revision": 1, "documents": null,
    });
    let view = node_view(Some(&node)).ok_or_else(invalid)?;
    let node_doc = document_id(&view);
    let old = point("p1", "v1", "question", 0, 2);
    let event = make("c1", "p1", &node_doc, None, Some(&old)).to_value();
    let history = json!({"events": [event], "shown": [event["event"]], "document": node_doc});
    let base = json!({
        "node": node,
        "history": history,
        "raw": [old.to_value()],
        "target": {"kind": "topic", "content": "front", "answer": "answer"},
        "source": docs("front", "answer"),
        "destination": docs("front", "answer"),
    });
    assert_eq!(plan_point_edit(&base)?["planned"], json!(false));
    let mut changed = base.clone();
    changed["target"]["kind"] = json!("cloze");
    changed["raw"] = json!([point("p1", "edited", "question", 0, 2).to_value()]);
    assert_eq!(plan_point_edit(&changed)?["planned"], json!(false));
    let mut empty = base;
    empty["target"]["kind"] = json!("cloze");
    empty["raw"] = json!([]);
    assert_eq!(plan_point_edit(&empty)?["planned"], json!(false));
    Ok(())
}
