use super::*;
use crate::mobile_point_exchange::sha_json;
use serde_json::json;

fn docs(content: &str, answer: &str) -> Value {
    json!({
        "content": {"text": content, "objects": []},
        "answer": {"text": answer, "objects": []},
    })
}

#[test]
fn move_plan_shifts_answer_points_into_merged_content() -> KnResult<()> {
    let content = "front";
    let answer = "answer";
    let merged = format!("{content}\n\n---\n\n{answer}");
    let raw = json!([{
        "id": "p", "name": "pt", "section": "answer", "ranges": [{"start": 0, "end": 2}],
    }]);
    let plan = plan_reading_point_move(&json!({
        "target": {"kind": "topic", "content": merged, "answer": ""},
        "previous": null,
        "raw": raw,
        "saved": null,
        "node": {"kind": "cloze", "content": content, "answer": answer, "documents": null},
        "from": docs(content, answer),
        "to": docs(&merged, ""),
    }))?;
    assert_eq!(plan["decision"], json!("apply"));
    assert_eq!(plan["moved"], json!(true));
    let expected = json!([{
        "id": "p", "name": "pt", "section": "question", "ranges": [{"start": 12, "end": 14}],
    }]);
    assert_eq!(plan["value"], expected);
    assert_eq!(plan["receipt"]["kind"], json!("set"));
    assert_eq!(
        plan["receipt"]["original"],
        json!(sha_json(&json!([content, answer])))
    );
    assert_eq!(plan["receipt"]["points"], json!(sha_json(&expected)));
    Ok(())
}

#[test]
fn move_plan_reverse_requires_matching_receipt_and_restores_answer() -> KnResult<()> {
    let content = "front";
    let answer = "answer";
    let merged = format!("{content}\n\n---\n\n{answer}");
    let raw = json!([{
        "id": "p", "name": "pt", "section": "question", "ranges": [{"start": 12, "end": 14}],
    }]);
    let saved = json!({
        "version": "v1",
        "original": sha_json(&json!([content, answer])),
        "points": sha_json(&raw),
    });
    let args = json!({
        "target": {"kind": "cloze", "content": content, "answer": answer},
        "previous": "v1",
        "raw": raw,
        "saved": saved,
        "node": {"kind": "cloze", "content": merged, "answer": "", "documents": null},
        "from": docs(&merged, ""),
        "to": docs(content, answer),
    });
    let plan = plan_reading_point_move(&args)?;
    assert_eq!(plan["decision"], json!("apply"));
    assert_eq!(plan["moved"], json!(true));
    assert_eq!(
        plan["value"],
        json!([{
            "id": "p", "name": "pt", "section": "answer", "ranges": [{"start": 0, "end": 2}],
        }])
    );
    assert_eq!(plan["receipt"]["kind"], json!("delete"));
    let mut stale = args;
    stale["previous"] = json!("v2");
    assert_eq!(plan_reading_point_move(&stale)?["decision"], json!("false"));
    Ok(())
}

#[test]
fn move_plan_handles_cleared_points_receipts_and_non_moves() -> KnResult<()> {
    let saved = json!({"version": "v1", "original": "a", "points": "b"});
    let cleared = plan_reading_point_move(&json!({
        "target": {"kind": "topic", "content": "front", "answer": ""},
        "previous": null,
        "raw": null,
        "saved": saved,
        "node": {"kind": "cloze", "content": "front", "answer": "answer", "documents": null},
        "from": docs("front", "answer"),
        "to": docs("front", ""),
    }))?;
    assert_eq!(cleared["decision"], json!("apply"));
    assert_eq!(cleared["moved"], json!(false));
    assert_eq!(cleared["receipt"]["kind"], json!("delete"));
    let empty = plan_reading_point_move(&json!({
        "target": {"kind": "topic", "content": "front", "answer": ""},
        "previous": null,
        "raw": [],
        "saved": null,
        "node": {"kind": "cloze", "content": "front", "answer": "answer", "documents": null},
        "from": docs("front", "answer"),
        "to": docs("front", ""),
    }))?;
    assert_eq!(empty["decision"], json!("none"));
    let folder = plan_reading_point_move(&json!({
        "target": {"kind": "folder", "content": "", "answer": ""},
        "previous": null,
        "raw": [],
        "saved": null,
        "node": null,
        "from": docs("", ""),
        "to": docs("", ""),
    }))?;
    assert_eq!(folder["decision"], json!("none"));
    let same = plan_reading_point_move(&json!({
        "target": {"kind": "cloze", "content": "front", "answer": "answer"},
        "previous": null,
        "raw": [{"id": "p", "name": "pt", "ranges": [{"start": 0, "end": 2}]}],
        "saved": null,
        "node": {"kind": "cloze", "content": "front", "answer": "answer", "documents": null},
        "from": docs("front", "answer"),
        "to": docs("front", "answer"),
    }))?;
    assert_eq!(same["decision"], json!("none"));
    Ok(())
}
