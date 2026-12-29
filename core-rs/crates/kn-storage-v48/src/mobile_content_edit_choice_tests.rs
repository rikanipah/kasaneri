//! 内容编辑选择纯计划单测：图片标记解析、布局核对与选择记录载荷。
use super::*;
use crate::mobile_content_write::sha256_hex;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};

pub(super) type Test = Result<(), Box<dyn std::error::Error>>;

pub(super) fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

/// 与桌面一致的版本号：编号不含待办起点，输出时回填绑定校验和。
pub(super) fn fake_hash(args: &Value) -> KnResult<Value> {
    let node = args.get("nodeId").and_then(Value::as_str).unwrap_or("");
    let parents = args.get("parents").cloned().unwrap_or_else(|| json!([]));
    let mut value = args.get("value").cloned().unwrap_or(Value::Null);
    let mut for_id = value.clone();
    if let Some(obj) = for_id.as_object_mut() {
        obj.remove("todoStart");
    }
    let id = sha256_hex(&js_json_value(&json!([
        "ir-card-content-v1",
        node,
        parents,
        for_id
    ])));
    if let Some(seed) = value.get("todoStart").cloned() {
        if let Some(obj) = value.as_object_mut() {
            let checksum = bind_todo_start(&id, &seed);
            let due = seed.get("due").cloned().unwrap_or(Value::Null);
            let origin = seed.get("origin").cloned().unwrap_or(Value::Null);
            obj.insert(
                "todoStart".to_owned(),
                json!({"due": due, "origin": origin, "checksum": checksum}),
            );
        }
    }
    let mut out = json!({"id": id, "nodeId": node, "parents": parents, "value": value});
    if let Some(created) = args.get("createdAt") {
        out["createdAt"] = created.clone();
    }
    Ok(out)
}

pub(super) fn op(name: &str, args: &Value) -> KnResult<Value> {
    crate::plan_store_plan_op(name, args, fake_hash)
        .ok_or_else(|| KnError::InvalidInput("未分发".into()))?
}

pub(super) fn content(title: &str) -> Value {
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

pub(super) fn todo_content(title: &str) -> Value {
    let mut value = content(title);
    value["priorityScale"] = json!("ascending-v1");
    value["todoStart"] = json!({
        "due": 100,
        "origin": {"read": 1, "later": 1, "sort": 1, "paused": false},
    });
    value
}

pub(super) fn version(node: &str, parents: &[&str], value: &Value) -> KnResult<Value> {
    make_content_version(fake_hash, node, &json!(parents), value, None)
}

pub(super) fn vid_of(version: &Value) -> String {
    version
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn box_id() -> String {
    "11111111-1111-4111-8111-111111111111".to_owned()
}

#[test]
fn complex_markers_match_desktop_rules() -> Test {
    let asset = vid('a');
    let mark = format!("![[asset:{asset}]]");
    let markers = |content: &str, answer: &str, source: Value, anchor: Value| {
        op(
            "planContentComplexImageMarkers",
            &json!({"content": content, "answer": answer, "sourceId": source, "anchor": anchor}),
        )
        .map(|out| out["markers"].clone())
    };
    assert_eq!(
        markers("纯文本", "", json!(null), json!(null))?,
        json!([[], []])
    );
    let one = markers(&mark, "", json!(null), json!(null))?;
    assert_eq!(one[0][0]["asset"], json!(asset));
    assert_eq!(one[0][0]["raw"], json!(mark));
    assert!(one[0][0].get("width").is_none());

    let width = format!("![[asset:{asset}|320|ir-name=fig.png]]");
    let parsed = markers(&width, "", json!(null), json!(null))?;
    assert_eq!(parsed[0][0]["width"], json!("320"));

    let boxed = format!("{},{},{},{},{}", box_id(), 0.1, 0.2, 0.3, 0.4);
    let mask = format!("![[asset:{asset}|ir-mask={boxed}]]");
    let parsed = markers(&mask, &mark, json!("src"), json!(null))?;
    assert_eq!(parsed[0][0]["mask"]["x"], json!(0.1));
    assert_eq!(parsed[1][0]["asset"], json!(asset));

    let boxes = format!("![[asset:{asset}|320|ir-boxes={boxed};{boxed}]]");
    assert_eq!(markers(&boxes, "", json!(null), json!(null))?, Value::Null);
    let other = "22222222-2222-4222-8222-222222222222".to_owned();
    let second = format!("{},{},{},{},{}", other, 0.5, 0.5, 0.2, 0.2);
    let two = format!("![[asset:{asset}|ir-boxes={boxed};{second}]]");
    let parsed = markers(&two, "", json!("src"), json!(null))?;
    assert_eq!(parsed[0][0]["boxes"].as_array().map(Vec::len), Some(2));

    let anchor = json!({"quote": "q", "prefix": "", "suffix": "", "start": 0});
    assert!(markers(&mask, "", json!("src"), anchor)?.is_array());
    assert_eq!(
        markers(&mask, "", json!("src"), json!({"quote": "q"}))?,
        Value::Null
    );
    assert_eq!(markers(&mask, "", json!("  "), json!(null))?, Value::Null);
    assert_eq!(markers(&mark, "", json!("src"), json!(null))?, Value::Null);

    // 混排、围栏、转义与非法字符。
    assert!(markers(&format!("说明 {mark}"), "", json!(null), json!(null))?.is_array());
    assert_eq!(
        markers(&format!("`{mark}`"), "", json!(null), json!(null))?,
        Value::Null
    );
    assert_eq!(
        markers(
            &format!("  ~~~\n{mark}\n  ~~~"),
            "",
            json!(null),
            json!(null)
        )?,
        Value::Null
    );
    assert_eq!(
        markers(
            &format!("说明\r~~~\r{mark}\r~~~"),
            "",
            json!(null),
            json!(null)
        )?,
        Value::Null
    );
    assert_eq!(
        markers(&format!("~~~\n{mark}"), "", json!(null), json!(null))?,
        Value::Null
    );
    assert_eq!(
        markers(&format!("\\{mark}"), "", json!(null), json!(null))?,
        json!([[], []])
    );
    assert_eq!(
        markers(&format!("    {mark}"), "", json!(null), json!(null))?,
        Value::Null
    );
    assert_eq!(
        markers(&format!("x &amp; {mark}"), "", json!(null), json!(null))?,
        Value::Null
    );
    assert_eq!(
        markers("x \u{FFFC}", "", json!(null), json!(null))?,
        Value::Null
    );
    let bad_mask =
        format!("![[asset:{asset}|ir-mask=11111111-1111-4111-8111-111111111111,0.9,0.9,0.3,0.3]]");
    assert_eq!(
        markers(&bad_mask, "", json!(null), json!(null))?,
        Value::Null
    );
    let bad_name = format!("![[asset:{asset}|ir-name=ir-mask.png]]");
    assert_eq!(
        markers(&bad_name, "", json!(null), json!(null))?,
        Value::Null
    );
    let nine = vec![mark.clone(); 9].join(" ");
    assert_eq!(markers(&nine, "", json!(null), json!(null))?, Value::Null);
    let link = format!("[图](https://example.com) {mark}");
    assert!(markers(&link, "", json!(null), json!(null))?.is_array());
    let formula = format!("$x+1$ {mark}");
    assert!(markers(&formula, "", json!(null), json!(null))?.is_array());
    Ok(())
}

#[test]
fn layout_checks_kind_flags_text_and_markers() {
    let asset = vid('a');
    let mark = format!("![[asset:{asset}]]");
    let mask =
        format!("![[asset:{asset}|ir-mask=11111111-1111-4111-8111-111111111111,0.1,0.1,0.2,0.2]]");
    assert_eq!(layout(&content("卡")), Some(String::new()));
    let mut value = content("卡");
    value["kind"] = json!("folder");
    assert_eq!(layout(&value), None);
    let mut value = content("卡");
    value["todoAdjustment"] = json!(null);
    assert_eq!(layout(&value), None);
    let mut value = content("卡");
    value["kindTransition"] = json!({});
    assert_eq!(layout(&value), None);
    let mut value = content("   ");
    value["content"] = json!(" \t");
    assert_eq!(layout(&value), None);
    let mut value = content("卡");
    value["sourceId"] = json!("s");
    assert_eq!(layout(&value), None);
    let mut value = content("卡");
    value["content"] = json!(format!("题 {mark}"));
    assert_eq!(layout(&value), Some(js_json_value(&json!([[mark], []]))));
    value["sourceId"] = json!("s");
    assert_eq!(layout(&value), None);
    value["content"] = json!(format!("题 {mask}"));
    assert!(layout(&value).is_some());
    let mut plain = content("卡");
    plain["answer"] = json!(format!("答 {mark}"));
    assert_eq!(layout(&plain), Some(js_json_value(&json!([[], [mark]]))));
}

#[test]
fn remember_choice_requires_two_heads_and_records_fields() -> Test {
    let del = json!({"id": vid('d'), "nodeId": "n1", "parents": [vid('p')], "value": null});
    let edit = version("n1", &[&vid('p')], &content("改"))?;
    let mut image_value = content("图");
    image_value["content"] = json!(format!("[[ASSET:{}]]", vid('a')));
    let edit_image = version("n1", &[&vid('p')], &image_value)?;
    let head = json!({
        "id": vid('h'),
        "nodeId": "n1",
        "parents": [vid('d'), vid_of(&edit)],
        "value": edit["value"],
    });
    let call = |heads: Value,
                head: &Value,
                selected: &str,
                index: Value,
                seq: Value|
     -> KnResult<Value> {
        op(
            "planContentEditChoiceRemember",
            &json!({"heads": heads, "head": head, "selectedId": selected, "indexId": index, "seq": seq}),
        )
    };
    let out = call(
        json!([del, edit]),
        &head,
        &vid_of(&edit),
        json!("idx"),
        json!(7),
    )?;
    assert_eq!(out["choice"], Value::Null);
    let out = call(
        json!([del, edit_image]),
        &head,
        &vid_of(&edit_image),
        json!("idx"),
        json!(7),
    )?;
    let choice = &out["choice"];
    assert_eq!(choice["nodeId"], json!("n1"));
    assert_eq!(choice["deletionId"], json!(vid('d')));
    assert_eq!(choice["editId"], json!(vid_of(&edit_image)));
    assert_eq!(choice["selectedId"], json!(vid_of(&edit_image)));
    assert_eq!(choice["headId"], json!(vid('h')));
    assert_eq!(choice["start"], json!(null));
    assert_eq!(choice["seq"], json!(7));
    assert_eq!(choice["indexId"], json!("idx"));
    assert_eq!(
        call(json!([del, edit_image]), &head, "x", json!(""), json!(7))?["choice"],
        Value::Null
    );
    assert_eq!(
        call(
            json!([del, edit_image]),
            &head,
            "x",
            json!("idx"),
            json!(1.5)
        )?["choice"],
        Value::Null
    );
    assert_eq!(
        call(json!([del]), &head, "x", json!("idx"), json!(1))?["choice"],
        Value::Null
    );
    assert_eq!(
        call(
            json!([del, edit_image, edit]),
            &head,
            "x",
            json!("idx"),
            json!(1)
        )?["choice"],
        Value::Null
    );

    let mark = op(
        "planContentEditChoiceHasImageMarker",
        &json!({"value": {"content": "[[ASSET:x]]", "answer": ""}}),
    )?;
    assert_eq!(mark["result"], json!(true));
    let none = op(
        "planContentEditChoiceHasImageMarker",
        &json!({"value": {"content": "x", "answer": "y"}}),
    )?;
    assert_eq!(none["result"], json!(false));
    Ok(())
}
