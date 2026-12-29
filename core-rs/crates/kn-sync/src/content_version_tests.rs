//! 内容版本纯函数黄金向量与非法输入用例：对齐 TS makeContentVersion / contentVersionCandidates / inspectVersionGraph。
use super::{content_version_candidates_json, content_version_json, inspect_version_graph_json};
use kn_kernel::KnError;
use serde_json::{json, Value};

fn ok_value(result: Result<Value, KnError>) -> Value {
    result.ok().unwrap_or_else(|| unreachable!())
}

fn make(args: Value) -> Value {
    ok_value(content_version_json(&args))
}

fn candidates(args: Value) -> Value {
    ok_value(content_version_candidates_json(&args))
}

fn graph(args: Value) -> Value {
    ok_value(inspect_version_graph_json(&args))
}

fn is_invalid(result: Result<Value, KnError>) -> bool {
    matches!(result, Err(KnError::InvalidInput(_)))
}

fn base_value() -> Value {
    json!({
        "kind": "material",
        "parentId": null,
        "sourceId": "node-source",
        "title": "摘录",
        "content": "正文",
        "answer": "",
        "position": 1,
        "priority": null,
        "anchor": null
    })
}

fn ranges_value() -> Value {
    json!({
        "kind": "material",
        "parentId": "10",
        "sourceId": "10",
        "title": "摘录",
        "content": "正文",
        "answer": "",
        "position": 1,
        "priority": 3,
        "priorityScale": "ascending-v1",
        "anchor": {
            "quote": "甲乙", "prefix": "前", "suffix": "后", "start": 3,
            "section": "question", "highlight": "extract",
            "ranges": [{"start": 0, "end": 1}, {"start": 1, "end": 2}],
            "stamp": "2:abc"
        }
    })
}

fn hex(ch: char) -> String {
    ch.to_string().repeat(64)
}

#[test]
fn plain_card_matches_ts_golden_and_key_order() {
    let out = make(json!({"nodeId": "n1", "parents": [], "value": base_value()}));
    assert_eq!(
        out["id"],
        json!("337f12d4ffc0211e3615d05faa95a6a9a632464fd839b6207f94495967aa2363")
    );
    assert_eq!(out["nodeId"], json!("n1"));
    assert_eq!(out["parents"], json!([]));
    assert!(out.get("createdAt").is_none());
    let text = serde_json::to_string(&out).ok().unwrap_or_default();
    assert_eq!(
        text,
        concat!(
            r#"{"id":"337f12d4ffc0211e3615d05faa95a6a9a632464fd839b6207f94495967aa2363","#,
            r#""nodeId":"n1","parents":[],"#,
            r#""value":{"kind":"material","parentId":null,"sourceId":"node-source","title":"摘录","#,
            r#""content":"正文","answer":"","position":1,"priority":null,"anchor":null}}"#
        )
    );
}

#[test]
fn ranges_stamp_and_parents_dedupe_sort_match_ts_golden() {
    let parents = json!([hex('b'), hex('a'), hex('b')]);
    let out = make(json!({
        "nodeId": "20", "parents": parents, "value": ranges_value(), "createdAt": 1700000000000i64
    }));
    assert_eq!(
        out["id"],
        json!("7ad83c9a6fd92ccd8956393cc07383291e06880727872afcfe19aa8313057343")
    );
    assert_eq!(out["parents"], json!([hex('a'), hex('b')]));
    assert_eq!(out["createdAt"], json!(1700000000000i64));
    let anchor = &out["value"]["anchor"];
    assert_eq!(
        anchor["ranges"],
        json!([{"start": 0, "end": 1}, {"start": 1, "end": 2}])
    );
    assert_eq!(anchor["stamp"], json!("2:abc"));
    let keys: Vec<&str> = out["value"]["anchor"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(
        keys,
        [
            "quote",
            "prefix",
            "suffix",
            "start",
            "section",
            "highlight",
            "ranges",
            "stamp"
        ]
    );
    // stamp 不参与版本哈希。
    let mut changed = ranges_value();
    changed["anchor"]["stamp"] = json!("other-stamp");
    let other = make(json!({"nodeId": "20", "parents": [hex('a'), hex('b')], "value": changed}));
    assert_eq!(other["id"], out["id"]);
    assert_eq!(other["value"]["anchor"]["stamp"], json!("other-stamp"));
}

#[test]
fn anchor_without_ranges_matches_legacy_hash_and_drops_optional_fields() {
    let mut value = ranges_value();
    value["anchor"]["ranges"] = json!([]);
    let out = make(json!({"nodeId": "20", "parents": [], "value": value}));
    assert_eq!(
        out["id"],
        json!("4b9eb7b2a4dd9d7264aafb04e244f51472adf756b65d9355d9d7a935cff67d51")
    );
    assert!(out["value"]["anchor"].get("ranges").is_none());
    let sparse = make(json!({
        "nodeId": "n6",
        "parents": [],
        "value": {
            "kind": "material", "parentId": null, "sourceId": "node-source",
            "title": "摘录", "content": "正文", "answer": "", "position": 1, "priority": null,
            "anchor": {"quote": "q", "prefix": "", "suffix": "", "highlight": "topic"}
        }
    }));
    assert_eq!(
        sparse["id"],
        json!("55a32edebdafd1ea969e1a65a032d297a508e0959b1fe2b3d8d644656afea1e0")
    );
    let keys: Vec<&str> = sparse["value"]["anchor"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(keys, ["quote", "prefix", "suffix", "highlight"]);
}

#[test]
fn adjustment_canonical_order_and_golden() {
    let mut value = base_value();
    value["priority"] = json!(3);
    value["priorityScale"] = json!("ascending-v1");
    value["todoAdjustment"] = json!({
        "due": 1700100000000i64,
        "progress": 0.5,
        "anchor": 1700086400000i64,
        "priority": 3,
        "at": 1700000000000i64,
        "digest": hex('d'),
        "event": "evt-1"
    });
    let out = make(json!({"nodeId": "n2", "parents": [], "value": value}));
    assert_eq!(
        out["id"],
        json!("84c9ee8423e5e2fe14e89bb7e033f2aefea385d47e6528f6760e1e1612a275fb")
    );
    let keys: Vec<&str> = out["value"]["todoAdjustment"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(
        keys,
        ["event", "digest", "at", "priority", "anchor", "progress", "due"]
    );
    let value_keys: Vec<&str> = out["value"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(
        value_keys,
        [
            "kind",
            "parentId",
            "sourceId",
            "title",
            "content",
            "answer",
            "position",
            "priority",
            "todoAdjustment",
            "priorityScale",
            "anchor"
        ]
    );
}

#[test]
fn adjustment_number_formatting_matches_js_json_stringify() {
    let cases = [
        (
            json!(1),
            "99b25bb319681f42c530ac7e3cfa44f50375c594065e079268e9b110fa407ed9",
        ),
        (
            json!(0.000001),
            "fe340b3ba1de951a578cccaffd2107084c7e67efc941f80f9df7a8a3b14db969",
        ),
        (
            json!(0.0000001),
            "b12b6290ced4311f4062ad1ed09ee9373d47634ec8c1aa27df089dde1d99bdee",
        ),
        (
            json!(1.0 / 3.0),
            "6fd1dd2c5cff6efe7a1396150b2b35ca92b5b4f6b1c7e2aa719dc23dac3762f7",
        ),
    ];
    for (progress, expected) in cases {
        let mut value = base_value();
        value["priority"] = json!(3);
        value["priorityScale"] = json!("ascending-v1");
        value["todoAdjustment"] = json!({
            "event": "evt-1", "digest": hex('d'), "at": 1700000000000i64, "priority": 3,
            "anchor": 1700086400000i64, "progress": progress, "due": 1700100000000i64
        });
        let out = make(json!({"nodeId": "np", "parents": [], "value": value}));
        assert_eq!(out["id"], json!(expected), "progress={progress}");
    }
}

#[test]
fn todo_start_and_kind_transition_bind_checksums() {
    let origin = json!({"read": 1, "later": 3, "sort": 2, "paused": false, "pending": 4});
    let mut start_value = base_value();
    start_value["priority"] = json!(4);
    start_value["priorityScale"] = json!("ascending-v1");
    start_value["todoStart"] = json!({"due": 1700000000000i64, "origin": origin, "checksum": ""});
    let out = make(json!({"nodeId": "n3", "parents": [], "value": start_value}));
    assert_eq!(
        out["id"],
        json!("5a291e0f84efd9365f107a71d191ad048a4b8a2bc379f4faa59639144774b155")
    );
    assert_eq!(
        out["value"]["todoStart"],
        json!({
            "due": 1700000000000i64,
            "origin": {"read": 1, "later": 3, "sort": 2, "paused": false, "pending": 4},
            "checksum": "a7548256c72c71d650f44dca7835f579a063381594575d27d5432cfd9f2cf168"
        })
    );
    let mut trans_value = base_value();
    trans_value["priority"] = json!(4);
    trans_value["priorityScale"] = json!("ascending-v1");
    trans_value["kindTransition"] = json!({
        "event": "12345678-1234-1234-1234-123456789abc",
        "before": hex('a'),
        "after": hex('b'),
        "due": 1700000000000i64,
        "reverse": false,
        "origin": origin,
        "checksum": ""
    });
    let out = make(json!({"nodeId": "n4", "parents": [], "value": trans_value}));
    assert_eq!(
        out["id"],
        json!("973db1a1d35cabd157a0b009406c97380cb0382c9365ad20e2ccd6d378dda127")
    );
    assert_eq!(
        out["value"]["kindTransition"]["checksum"],
        json!("97126ff905a0e1a12173dab5808af18e7d34994d32af0e20a6b7ca1cfa4c8f94")
    );
    let keys: Vec<&str> = out["value"]["kindTransition"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(
        keys,
        ["event", "before", "after", "due", "reverse", "origin", "checksum"]
    );
    let value_keys: Vec<&str> = out["value"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    assert_eq!(value_keys.last(), Some(&"kindTransition"));
}

#[test]
fn deleted_version_with_null_value_matches_ts_golden() {
    let out = make(json!({"nodeId": "n5", "parents": ["p1"], "value": null, "createdAt": 5}));
    assert_eq!(
        out["id"],
        json!("d64ad2cb58ca8acf04c3da975d5fd9c549237ec1ab9547f5e1d73f614badef95")
    );
    assert!(out["value"].is_null());
    assert_eq!(out["createdAt"], json!(5));
}

#[test]
fn candidates_include_with_and_without_ranges() {
    let out = candidates(json!({
        "nodeId": "20", "parents": [hex('b'), hex('a'), hex('b')], "value": ranges_value()
    }));
    assert_eq!(
        out["candidates"],
        json!([
            "7ad83c9a6fd92ccd8956393cc07383291e06880727872afcfe19aa8313057343",
            "3b64352374f221eac626faf4b0eace83a360b86c6a44920ba1d75b1388b0df43"
        ])
    );
    let mut no_ranges = ranges_value();
    no_ranges["anchor"]
        .as_object_mut()
        .map(|m| m.remove("ranges"));
    let single = candidates(json!({"nodeId": "20", "parents": [], "value": no_ranges}));
    assert_eq!(
        single["candidates"],
        json!(["4b9eb7b2a4dd9d7264aafb04e244f51472adf756b65d9355d9d7a935cff67d51"])
    );
}

#[test]
fn parents_sort_uses_js_utf16_code_units() {
    let value = json!({
        "kind": "material", "parentId": null, "sourceId": null, "title": "摘录",
        "content": "正文", "answer": "", "position": 1, "priority": null, "anchor": null
    });
    let first = make(json!({"nodeId": "n", "parents": ["\u{1F600}", "\u{E000}"], "value": value}));
    let second = make(json!({"nodeId": "n", "parents": ["\u{E000}", "\u{1F600}"], "value": value}));
    assert_eq!(first["parents"], json!(["\u{1F600}", "\u{E000}"]));
    assert_eq!(
        first["id"],
        json!("dca6c8cbccc692dafd866f0114346198786f9720a4b4733c30404becddbe7172")
    );
    assert_eq!(second["id"], first["id"]);
}

#[test]
fn version_graph_reports_missing_and_heads() {
    let out = graph(json!({
        "nodeId": "n1",
        "rows": [
            {"id": "c", "nodeId": "n1", "parents": ["a"], "createdAt": 3},
            {"id": "a", "nodeId": "n1", "parents": []},
            {"id": "b", "nodeId": "n1", "parents": ["z", "y"]},
            {"id": "a", "nodeId": "n1", "parents": []}
        ]
    }));
    assert_eq!(out["missing"], json!(["y", "z"]));
    assert_eq!(out["headIds"], json!(["b", "c"]));
    let empty = graph(json!({"nodeId": "n1", "rows": []}));
    assert_eq!(empty, json!({"missing": [], "headIds": []}));
    let single =
        graph(json!({"nodeId": "n1", "rows": [{"id": "only", "nodeId": "n1", "parents": []}]}));
    assert_eq!(single, json!({"missing": [], "headIds": ["only"]}));
}

#[test]
fn invalid_inputs_are_rejected_with_invalid_input() {
    let valid = json!({"nodeId": "n1", "parents": [], "value": base_value()});
    assert!(is_invalid(content_version_json(&json!([]))));
    assert!(is_invalid(content_version_json(
        &json!({"parents": [], "value": base_value()})
    )));
    assert!(is_invalid(content_version_json(
        &json!({"nodeId": "", "parents": [], "value": base_value()})
    )));
    assert!(is_invalid(content_version_json(
        &json!({"nodeId": "n", "parents": "x", "value": base_value()})
    )));
    assert!(is_invalid(content_version_json(
        &json!({"nodeId": "n", "parents": [1], "value": base_value()})
    )));
    assert!(is_invalid(content_version_json(
        &json!({"nodeId": "n", "parents": [""], "value": base_value()})
    )));
    assert!(is_invalid(content_version_json(
        &json!({"nodeId": "n", "parents": []})
    )));
    assert!(is_invalid(content_version_json(&json!({
        "nodeId": "n", "parents": [], "value": base_value(), "extra": true
    }))));
    let mut bad = valid.clone();
    bad["createdAt"] = json!(-1);
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["createdAt"] = json!(1.5);
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["kind"] = json!("unknown");
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["anchor"] =
        json!({"quote": "q", "prefix": "", "suffix": "", "highlight": "unknown"});
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["anchor"] = json!({
        "quote": "q", "prefix": "", "suffix": "", "ranges": [{"start": 2, "end": 1}]
    });
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["position"] = json!(1.5);
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["priorityScale"] = json!("ascending-v1");
    bad["value"]["priority"] = json!(11);
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["priority"] = json!(3);
    bad["value"]["priorityScale"] = json!("ascending-v1");
    bad["value"]["todoAdjustment"] = json!({
        "event": "e", "digest": hex('d'), "at": 10, "priority": 4, "anchor": 10, "progress": 0.5, "due": 10
    });
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["kindTransition"] = json!({"event": "short"});
    assert!(is_invalid(content_version_json(&bad)));
    let mut bad = valid.clone();
    bad["value"]["todoStart"] =
        json!({"due": 1, "origin": {"read": 1, "later": 1, "sort": 1, "paused": true}});
    assert!(is_invalid(content_version_json(&bad)));
    assert!(is_invalid(content_version_candidates_json(
        &json!({"nodeId": "n", "parents": []})
    )));
    assert!(is_invalid(content_version_candidates_json(&json!({
        "nodeId": "n", "parents": [], "value": base_value(), "createdAt": 1
    }))));
    assert!(is_invalid(inspect_version_graph_json(
        &json!({"nodeId": "n", "rows": "x"})
    )));
    assert!(is_invalid(inspect_version_graph_json(&json!({
        "nodeId": "n", "rows": [{"id": "a", "nodeId": "other", "parents": []}]
    }))));
    assert!(is_invalid(inspect_version_graph_json(&json!({
        "nodeId": "n", "rows": [{"id": "a", "nodeId": "n", "parents": "x"}]
    }))));
    assert!(is_invalid(inspect_version_graph_json(&json!({
        "nodeId": "n", "rows": [{"id": "a", "nodeId": "n", "parents": [], "createdAt": -2}]
    }))));
}
