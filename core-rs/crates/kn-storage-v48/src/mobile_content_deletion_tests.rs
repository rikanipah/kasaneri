//! 内容删除接收纯计划单测：请求校验、历史状态、头版本合并/镜像/恢复与图片完整性。
use super::*;
use kn_kernel::KnError;
use serde_json::{json, Map, Value};
type Test = Result<(), Box<dyn std::error::Error>>;

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::new();
            for key in keys {
                out.insert(key.clone(), canonical(&map[key]));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        other => other.clone(),
    }
}

fn fake_hash(args: &Value) -> KnResult<Value> {
    let node = args
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput("缺少节点".into()))?;
    let parents = args.get("parents").cloned().unwrap_or_else(|| json!([]));
    let mut value = args.get("value").cloned().unwrap_or(Value::Null);
    if let Some(obj) = value.as_object() {
        if !["kind", "title", "content", "answer"]
            .iter()
            .all(|key| obj.get(*key).is_some_and(Value::is_string))
        {
            return Err(KnError::InvalidInput("内容非法".into()));
        }
    } else if !value.is_null() {
        return Err(KnError::InvalidInput("内容非法".into()));
    }
    let payload = format!(
        "v1|{node}|{}|{}",
        js_json_value(&canonical(&parents)),
        js_json_value(&canonical(&value))
    );
    let id = sha256_hex(&payload);
    let seed = value
        .as_object()
        .and_then(|obj| obj.get("todoStart"))
        .filter(|seed| js_truthy(seed))
        .cloned();
    if let Some(seed) = seed {
        let due = seed.get("due").cloned().unwrap_or(Value::Null);
        let origin = seed.get("origin").cloned().unwrap_or(Value::Null);
        let sum = sha256_hex(&js_json_value(&json!(["todo-start-v1", id, due, origin])));
        if let Some(obj) = value
            .as_object_mut()
            .and_then(|map| map.get_mut("todoStart"))
            .and_then(Value::as_object_mut)
        {
            obj.insert("checksum".to_owned(), Value::String(sum));
        }
    }
    let mut out = json!({"id": id, "nodeId": node, "parents": parents, "value": value});
    if let Some(created) = args.get("createdAt") {
        out["createdAt"] = created.clone();
    }
    Ok(out)
}

fn op(name: &str, args: &Value) -> KnResult<Value> {
    crate::plan_store_plan_op(name, args, fake_hash)
        .ok_or_else(|| KnError::InvalidInput("未分发".into()))?
}

fn content(title: &str) -> Value {
    json!({
        "kind": "material",
        "parentId": "f",
        "sourceId": null,
        "title": title,
        "content": "正文",
        "answer": "",
        "anchor": null,
        "position": 1,
        "priority": 5,
    })
}

fn todo_content(title: &str, due: i64) -> Value {
    let mut value = content(title);
    value["todoStart"] =
        json!({"due": due, "origin": {"read": 1, "later": 1, "sort": 1, "paused": false}});
    value
}

fn version(id: &str, parents: &[&str], value: Value) -> Value {
    json!({"id": id, "nodeId": "n1", "parents": parents, "value": value})
}

fn hc(
    deletion: &str,
    parent: &Value,
    head: &Value,
    other: Option<&Value>,
    choice: Value,
) -> KnResult<Value> {
    op(
        "planContentDeletionHead",
        &json!({
            "deletionId": deletion,
            "parent": parent,
            "head": head,
            "other": other.cloned().unwrap_or(Value::Null),
            "choice": choice,
        }),
    )
}

#[test]
fn request_validates_shape_digest_and_echoes() -> Test {
    let parent = vid('a');
    let id = make_content_version(fake_hash, "n1", &json!([parent]), &Value::Null, None)?["id"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let raw = json!({"id": id, "nodeId": "n1", "parents": [parent], "value": null, "createdAt": 5});
    let out = op(
        "planContentDeletionRequest",
        &json!({"raw": raw, "restore": true, "historyDigest": vid('b')}),
    )?;
    assert_eq!(out["request"]["restore"], json!(true));
    assert_eq!(out["request"]["historyDigest"], json!(vid('b')));
    assert_eq!(out["request"]["deletion"], raw);
    let plain = op("planContentDeletionRequest", &json!({"raw": raw}))?;
    assert_eq!(plain["request"]["restore"], json!(false));
    assert!(plain["request"].get("historyDigest").is_none());

    let mut bads = vec![
        json!({"raw": null}),
        json!({"raw": [raw]}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [parent], "value": null, "createdAt": 5, "extra": 1}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [parent], "value": null, "createdAt": -1}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [parent], "value": null, "createdAt": 1.5}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [parent], "value": {"kind": "material"}, "createdAt": 5}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [parent, parent], "value": null, "createdAt": 5}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [], "value": null, "createdAt": 5}}),
        json!({"raw": {"id": id, "nodeId": "folder:unfiled", "parents": [parent], "value": null, "createdAt": 5}}),
        json!({"raw": {"id": id, "nodeId": " \t", "parents": [parent], "value": null, "createdAt": 5}}),
        json!({"raw": {"id": vid('c'), "nodeId": "n1", "parents": [parent], "value": null, "createdAt": 5}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": [parent], "createdAt": 5}}),
        json!({"raw": {"id": id, "nodeId": "n1", "parents": ["x"], "value": null, "createdAt": 5}}),
        json!({"raw": raw, "restore": "true"}),
        json!({"raw": raw, "restore": null}),
        json!({"raw": raw, "historyDigest": "x"}),
        json!({"raw": raw, "historyDigest": null}),
    ];
    for args in bads.drain(..) {
        let out = op("planContentDeletionRequest", &args)?;
        assert_eq!(out["request"], Value::Null, "{args}");
    }
    Ok(())
}

#[test]
fn history_orders_conflict_undone_and_digest() -> Test {
    let h = |conflict: bool,
             rows: Value,
             expected: Option<Value>|
     -> Result<String, Box<dyn std::error::Error>> {
        let args = json!({
            "conflict": conflict,
            "rows": rows,
            "hasExpected": expected.is_some(),
            "expected": expected.unwrap_or(Value::Null),
        });
        Ok(op("planContentDeletionHistory", &args)?["status"]
            .as_str()
            .unwrap_or_default()
            .to_owned())
    };
    let rows = json!([{"event_id": "b", "undone_at": null}, {"event_id": "a", "undone_at": null}]);
    assert_eq!(
        h(true, json!([{"event_id": "x", "undone_at": 1}]), None)?,
        "schedule_conflict"
    );
    assert_eq!(
        h(false, json!([{"event_id": "x", "undone_at": 0}]), None)?,
        "history_undone"
    );
    assert_eq!(h(false, json!([]), None)?, "ok");
    assert_eq!(h(false, rows.clone(), None)?, "history_changed");
    let digest = sha256_hex(&js_json_value(&json!(["a", "b"])));
    assert_eq!(h(false, rows.clone(), Some(json!(digest)))?, "ok");
    assert_eq!(
        h(false, rows.clone(), Some(json!(vid('a'))))?,
        "history_changed"
    );
    assert_eq!(h(false, rows, Some(Value::Null))?, "history_changed");
    let empty = sha256_hex(&js_json_value(&json!([])));
    assert_eq!(h(false, json!([]), Some(json!(empty)))?, "ok");
    Ok(())
}

#[test]
fn head_accepts_direct_and_single_parent_only_when_hash_matches() -> Test {
    let del = vid('d');
    let direct = version(&del, &[&vid('x')], Value::Null);
    assert_eq!(
        hc(
            &del,
            &version(&vid('p'), &[], todo_content("原", 100)),
            &direct,
            None,
            Value::Null
        )?["decision"],
        "true"
    );
    let unrelated = version(&vid('e'), &[&vid('x')], Value::Null);
    assert_eq!(
        hc(
            &del,
            &version(&vid('p'), &[], content("原")),
            &unrelated,
            None,
            Value::Null
        )?["decision"],
        "false"
    );
    let parent = version(&vid('p'), &[], todo_content("原", 100));
    let expected = make_content_version(fake_hash, "n1", &json!([del]), &parent["value"], None)?;
    assert_eq!(
        hc(&del, &parent, &expected, None, Value::Null)?["decision"],
        "true"
    );
    let mut forged = expected.clone();
    forged["id"] = json!(vid('e'));
    assert_eq!(
        hc(&del, &parent, &forged, None, Value::Null)?["decision"],
        "false"
    );
    let mut altered = expected.clone();
    altered["value"]["todoStart"]["checksum"] = json!(vid('0'));
    assert_eq!(
        hc(&del, &parent, &altered, None, Value::Null)?["decision"],
        "false"
    );
    Ok(())
}

#[test]
fn head_dual_parent_merge_mirror_and_choice() -> Test {
    let del = vid('d');
    let parent = version(&vid('p'), &[], todo_content("原", 100));
    let edited = json!({"kind": "material", "parentId": "f", "sourceId": null, "title": "改", "content": "正文", "answer": "", "anchor": null, "position": 1, "priority": 5, "todoStart": parent["value"]["todoStart"].clone()});
    let other = make_content_version(fake_hash, "n1", &json!([vid('q')]), &edited, None)?;
    let other_id = other["id"].as_str().unwrap_or_default().to_owned();
    let head = make_content_version(
        fake_hash,
        "n1",
        &json!([del, other_id]),
        &other["value"],
        None,
    )?;
    assert_eq!(
        hc(&del, &parent, &head, None, Value::Null)?["decision"],
        "false"
    );
    assert_eq!(
        hc(&del, &parent, &head, Some(&other), Value::Null)?["decision"],
        "needChoice"
    );
    assert_eq!(
        hc(&del, &parent, &head, Some(&other), json!(false))?["decision"],
        "false"
    );
    assert_eq!(
        hc(&del, &parent, &head, Some(&other), json!("local"))?["decision"],
        "true"
    );
    assert_eq!(
        hc(&del, &parent, &head, Some(&other), json!("mirror"))?["decision"],
        "mirror"
    );

    // 直接沿用原起点的同图编辑仍需真实选择裁决。
    let image_value = json!({"kind": "material", "parentId": "f", "sourceId": null, "title": "图", "content": "x [[asset:".to_owned() + &vid('a') + "]]", "answer": "", "anchor": null, "position": 1, "priority": 5, "todoStart": parent["value"]["todoStart"].clone()});
    let direct_edit =
        make_content_version(fake_hash, "n1", &json!([vid('p')]), &image_value, None)?;
    let direct_id = direct_edit["id"].as_str().unwrap_or_default().to_owned();
    let direct_head = make_content_version(
        fake_hash,
        "n1",
        &json!([del, direct_id]),
        &direct_edit["value"],
        None,
    )?;
    assert_eq!(
        hc(&del, &parent, &direct_head, Some(&direct_edit), Value::Null)?["decision"],
        "needChoice"
    );
    assert_eq!(
        hc(
            &del,
            &parent,
            &direct_head,
            Some(&direct_edit),
            json!("mirror")
        )?["decision"],
        "mirror"
    );

    // 结构不符、种类不符、起点漂移一律拒绝。
    let mut wrong_node = other.clone();
    wrong_node["nodeId"] = json!("n2");
    assert_eq!(
        hc(&del, &parent, &head, Some(&wrong_node), json!("local"))?["decision"],
        "false"
    );
    let mut wrong_kind = other.clone();
    wrong_kind["value"]["kind"] = json!("cloze");
    assert_eq!(
        hc(&del, &parent, &head, Some(&wrong_kind), json!("local"))?["decision"],
        "false"
    );
    let mut drifted = edited.clone();
    drifted["todoStart"]["due"] = json!(101);
    let drifted_other = make_content_version(fake_hash, "n1", &json!([vid('q')]), &drifted, None)?;
    let drifted_head = make_content_version(
        fake_hash,
        "n1",
        &json!([del, drifted_other["id"].as_str().unwrap_or_default()]),
        &drifted_other["value"],
        None,
    )?;
    assert_eq!(
        hc(
            &del,
            &parent,
            &drifted_head,
            Some(&drifted_other),
            json!("local")
        )?["decision"],
        "false"
    );

    // 选择删除墓碑时不核对编辑起点。
    let tomb = make_content_version(fake_hash, "n1", &json!([del, other_id]), &Value::Null, None)?;
    assert_eq!(
        hc(&del, &parent, &tomb, Some(&drifted_other), json!("local"))?["decision"],
        "true"
    );
    assert_eq!(
        hc(&del, &parent, &tomb, Some(&drifted_other), json!("mirror"))?["decision"],
        "mirror"
    );

    // 无起点凭据时双方都缺失起点仍视为一致。
    let bare_parent = version(&vid('p'), &[], content("无起点"));
    let bare_edit = make_content_version(
        fake_hash,
        "n1",
        &json!([vid('q')]),
        &content("无起点改"),
        None,
    )?;
    let bare_id = bare_edit["id"].as_str().unwrap_or_default().to_owned();
    let bare_head = make_content_version(
        fake_hash,
        "n1",
        &json!([del, bare_id]),
        &bare_edit["value"],
        None,
    )?;
    assert_eq!(
        hc(
            &del,
            &bare_parent,
            &bare_head,
            Some(&bare_edit),
            json!("local")
        )?["decision"],
        "true"
    );

    let three_id = vid('e');
    let x = vid('x');
    let y = vid('y');
    let three = version(&three_id, &[&del, &x, &y], content("三亲"));
    assert_eq!(
        hc(&del, &parent, &three, None, Value::Null)?["decision"],
        "false"
    );
    Ok(())
}

#[test]
fn restore_rule_creates_head_only_for_applied_local_deletion() -> Test {
    let del = vid('d');
    let parent = version(&vid('p'), &[], todo_content("原", 100));
    let call = |before: &str, local: Value, editing: bool| -> KnResult<Value> {
        op(
            "planContentDeletionRestore",
            &json!({
                "nodeId": "n1",
                "deletionId": del,
                "parent": parent,
                "before": before,
                "localId": local,
                "editing": editing,
                "now": 1234,
            }),
        )
    };
    assert_eq!(call("live", json!(del), false)?["action"], "return");
    assert_eq!(call("deleted", json!(vid('e')), false)?["action"], "return");
    assert_eq!(call("deleted", Value::Null, false)?["action"], "return");
    assert_eq!(call("deleted", json!(del), true)?["action"], "editing");
    let created = call("deleted", json!(del), false)?;
    assert_eq!(created["action"], "create");
    let expected = make_content_version(
        fake_hash,
        "n1",
        &json!([del]),
        &parent["value"],
        Some(&json!(1234)),
    )?;
    assert_eq!(created["head"], expected);
    Ok(())
}

#[test]
fn images_require_markers_metadata_and_digest() -> Test {
    let id = vid('a');
    let call = |args: Value| -> KnResult<bool> {
        Ok(op("planContentDeletionImages", &args)?["ok"]
            .as_bool()
            .unwrap_or(false))
    };
    let asset = |present: bool, size: f64, mime: &str, digest: Value| json!({"id": id, "present": present, "size": size, "mime": mime, "digest": digest});
    assert!(call(
        json!({"content": "正文", "answer": "", "markersValid": false, "ids": [], "assets": []})
    )?);
    assert!(!call(
        json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": false, "ids": [id], "assets": []})
    )?);
    assert!(!call(
        json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [], "assets": []})
    )?);
    let ok_asset = asset(true, 100.0, "image/png", json!(id));
    assert!(call(
        json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [id], "assets": [ok_asset.clone()]})
    )?);
    assert!(call(
        json!({"content": "", "answer": "x [[ASSET:".to_owned() + &id + "]]", "markersValid": true, "ids": [id], "assets": [ok_asset.clone()]})
    )?);
    assert!(call(
        json!({"content": "x [[a\u{017F}\u{017F}et:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [id], "assets": [ok_asset.clone()]})
    )?);
    assert!(call(
        json!({"content": "x \u{FFFC}", "answer": "", "markersValid": true, "ids": [id], "assets": [ok_asset.clone()]})
    )?);
    assert!(call(
        json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [id, id], "assets": [ok_asset.clone()]})
    )?);
    for bad in [
        asset(true, 4_194_305.0, "image/png", json!(id)),
        asset(true, 100.0, "image/gif", json!(id)),
        asset(true, 100.0, "image/png\n", json!(id)),
        asset(true, 100.0, "image/png", json!(vid('b'))),
        asset(true, 100.0, "image/png", Value::Null),
        asset(false, 100.0, "image/png", json!(id)),
    ] {
        assert!(
            !call(
                json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [id], "assets": [bad.clone()]})
            )?,
            "{bad}"
        );
    }
    assert!(call(
        json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [id], "assets": [asset(true, 4_194_304.0, "IMAGE/JPEG", json!(id))]})
    )?);
    assert!(!call(
        json!({"content": "x [[asset:".to_owned() + &id + "]]", "answer": "", "markersValid": true, "ids": [id], "assets": []})
    )?);
    let other = vid('b');
    let second = json!({"id": other, "present": true, "size": 10.0, "mime": "image/webp", "digest": vid('c')});
    assert!(!call(
        json!({"content": "x [[asset:".to_owned() + &id + "]] [[asset:" + &other + "]]", "answer": "", "markersValid": true, "ids": [id, other], "assets": [ok_asset, second]})
    )?);
    assert!(
        crate::plan_store_plan_op("planContentDeletionUnknown", &json!({}), fake_hash).is_none()
    );
    Ok(())
}
