//! 内容编辑选择合并链单测：链规划、逐档核验、本机/镜像裁决与错误传播。
use super::tests::{content, op, todo_content, version, vid, vid_of, Test};
use super::*;
use serde_json::{json, Value};

struct Chain {
    original: Value,
    edits: Vec<Value>,
    graph: Value,
    deletion_id: String,
}

fn chain(
    original_value: Value,
    edit_values: Vec<Value>,
) -> Result<Chain, Box<dyn std::error::Error>> {
    let original = version("n1", &[], &original_value)?;
    let mut parent_id = vid_of(&original);
    let mut edits = Vec::new();
    let mut graph = vec![json!({"versionId": vid_of(&original), "parents": []})];
    for value in edit_values {
        let edit = version("n1", &[&parent_id], &value)?;
        graph.push(json!({"versionId": vid_of(&edit), "parents": [parent_id]}));
        parent_id = vid_of(&edit);
        edits.push(edit);
    }
    Ok(Chain {
        original,
        edits,
        graph: Value::Array(graph),
        deletion_id: vid('d'),
    })
}

fn chain_call(
    c: &Chain,
    edit: &Value,
    local: Value,
    has_choice: bool,
    choice: Value,
    index: Value,
    since: Value,
) -> KnResult<Value> {
    op(
        "planContentEditChoiceChain",
        &json!({
            "nodeId": "n1",
            "parent": c.original,
            "deletionId": c.deletion_id,
            "edit": edit,
            "head": edit,
            "local": local,
            "hasChoice": has_choice,
            "choice": choice,
            "indexId": index,
            "sinceRow": since,
            "graph": c.graph,
        }),
    )
}

fn verify_call(
    c: &Chain,
    ids: &[String],
    versions: Vec<Value>,
    has_choice: bool,
) -> KnResult<Value> {
    op(
        "planContentEditChoiceVerify",
        &json!({
            "parent": c.original,
            "ids": ids,
            "versions": versions,
            "hasChoice": has_choice,
        }),
    )
}

#[test]
fn chain_and_verify_accept_matching_history_and_choose_local_or_mirror() -> Test {
    let mut first = todo_content("原");
    first["title"] = json!("改一");
    let mut second = todo_content("原");
    second["title"] = json!("改二");
    let c = chain(todo_content("原"), vec![first, second])?;
    let last = c.edits.last().cloned().unwrap_or(Value::Null);
    let last_id = vid_of(&last);
    let local = json!({"version_id": last_id, "applied_version_id": last_id});
    let plan = chain_call(
        &c,
        &last,
        local.clone(),
        false,
        json!(null),
        json!("idx"),
        json!(null),
    )?;
    assert_eq!(plan["status"], json!("verify"));
    let ids: Vec<String> = plan["ids"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    assert_eq!(ids, vec![last_id.clone(), vid_of(&c.edits[0])]);
    let versions = vec![last.clone(), c.edits[0].clone()];
    assert_eq!(
        verify_call(&c, &ids, versions.clone(), false)?["decision"],
        json!("mirror")
    );
    assert_eq!(
        verify_call(&c, &ids, versions, true)?["decision"],
        json!("local")
    );

    // 起点漂移、改位置都拒绝。
    let mut drifted = todo_content("原");
    drifted["todoStart"]["due"] = json!(101);
    let c_bad = chain(todo_content("原"), vec![drifted.clone(), drifted])?;
    let bad = c_bad.edits[1].clone();
    let bad_id = vid_of(&bad);
    let local_bad = json!({"version_id": bad_id, "applied_version_id": bad_id});
    let plan = chain_call(
        &c_bad,
        &bad,
        local_bad,
        false,
        json!(null),
        json!(null),
        json!(null),
    )?;
    assert_eq!(plan["status"], json!("verify"));
    assert_eq!(
        verify_call(
            &c_bad,
            &[bad_id, vid_of(&c_bad.edits[0])],
            vec![bad, c_bad.edits[0].clone()],
            false
        )?["decision"],
        json!(false)
    );

    let mut moved = todo_content("原");
    moved["position"] = json!(2);
    let c_move = chain(todo_content("原"), vec![moved])?;
    let edit = c_move.edits[0].clone();
    assert_eq!(
        verify_call(&c_move, &[vid_of(&edit)], vec![edit], false)?["decision"],
        json!(false)
    );
    Ok(())
}

#[test]
fn chain_rejects_mismatch_choice_graph_and_length() -> Test {
    let mut first = content("原");
    first["title"] = json!("一");
    let mut second = content("原");
    second["title"] = json!("二");
    let c = chain(content("原"), vec![first, second])?;
    let last = c.edits[1].clone();
    let last_id = vid_of(&last);
    let local = json!({"version_id": last_id, "applied_version_id": last_id});
    let ok = chain_call(
        &c,
        &last,
        local.clone(),
        false,
        json!(null),
        json!("idx"),
        json!(null),
    )?;
    assert_eq!(ok["status"], json!("verify"));

    // 本机未指向头版本。
    let stale = json!({"version_id": vid('x'), "applied_version_id": last_id});
    assert_eq!(
        chain_call(
            &c,
            &last,
            stale,
            false,
            json!(null),
            json!("idx"),
            json!(null)
        )?["status"],
        json!("reject")
    );

    // 选择记录逐字段核对。
    let good_choice = json!({
        "nodeId": "n1",
        "deletionId": c.deletion_id,
        "editId": last_id,
        "selectedId": last_id,
        "headId": last_id,
        "start": null,
        "seq": 3,
        "indexId": "idx",
    });
    let since = json!({"version_id": last_id, "seq": 3});
    assert_eq!(
        chain_call(
            &c,
            &last,
            local.clone(),
            true,
            good_choice.clone(),
            json!("idx"),
            since.clone()
        )?["status"],
        json!("verify")
    );
    for (key, value) in [
        ("nodeId", json!("n2")),
        ("headId", json!(vid('h'))),
        ("editId", json!(vid('e'))),
        ("deletionId", json!(vid('x'))),
        ("selectedId", json!(vid('s'))),
        ("start", json!("sum")),
        ("indexId", json!("other")),
        ("seq", json!(0)),
    ] {
        let mut bad = good_choice.clone();
        bad[key] = value;
        assert_eq!(
            chain_call(
                &c,
                &last,
                local.clone(),
                true,
                bad,
                json!("idx"),
                since.clone()
            )?["status"],
            json!("reject"),
            "{key}"
        );
    }
    assert_eq!(
        chain_call(
            &c,
            &last,
            local.clone(),
            true,
            json!(null),
            json!("idx"),
            since.clone()
        )?["status"],
        json!("reject")
    );
    assert_eq!(
        chain_call(
            &c,
            &last,
            local.clone(),
            true,
            good_choice.clone(),
            json!("idx"),
            json!({"version_id": last_id, "seq": 4})
        )?["status"],
        json!("reject")
    );
    assert_eq!(
        chain_call(
            &c,
            &last,
            local.clone(),
            true,
            good_choice,
            json!("idx"),
            json!(null)
        )?["status"],
        json!("reject")
    );

    // 图缺项、多亲与环均拒绝。
    let missing_graph = json!([{"versionId": last_id, "parents": [vid('z')]}]);
    let args = json!({
        "parent": c.original,
        "deletionId": c.deletion_id,
        "edit": last,
        "head": last,
        "local": local,
        "hasChoice": false,
        "graph": missing_graph,
    });
    assert_eq!(
        op("planContentEditChoiceChain", &args)?["status"],
        json!("reject")
    );
    let multi = json!([{"versionId": last_id, "parents": [vid('a'), vid('b')]}]);
    let args = json!({
        "parent": c.original,
        "deletionId": c.deletion_id,
        "edit": last,
        "head": last,
        "local": local,
        "hasChoice": false,
        "graph": multi,
    });
    assert_eq!(
        op("planContentEditChoiceChain", &args)?["status"],
        json!("reject")
    );
    let a = vid('a');
    let cycle_graph = json!([{"versionId": a, "parents": [a]}]);
    let edit_a = json!({"id": a, "nodeId": "n1", "parents": [a], "value": content("x")});
    let args = json!({
        "parent": c.original,
        "deletionId": c.deletion_id,
        "edit": edit_a,
        "head": edit_a,
        "local": {"version_id": a, "applied_version_id": a},
        "hasChoice": false,
        "graph": cycle_graph,
    });
    assert_eq!(
        op("planContentEditChoiceChain", &args)?["status"],
        json!("reject")
    );

    // 非图编辑至少需要两档；编辑即父版本一律拒绝。
    let mut only_value = content("原");
    only_value["title"] = json!("一");
    let single = chain(content("原"), vec![only_value])?;
    let only = single.edits[0].clone();
    let only_id = vid_of(&only);
    let local_single = json!({"version_id": only_id, "applied_version_id": only_id});
    assert_eq!(
        chain_call(
            &single,
            &only,
            local_single,
            false,
            json!(null),
            json!(null),
            json!(null)
        )?["status"],
        json!("reject")
    );
    let original_id = vid_of(&c.original);
    let same = chain_call(
        &c,
        &c.original,
        json!({"version_id": original_id, "applied_version_id": original_id}),
        false,
        json!(null),
        json!(null),
        json!(null),
    )?;
    assert_eq!(same["status"], json!("reject"));
    Ok(())
}

#[test]
fn image_edit_accepts_single_step_and_rejects_marker_changes() -> Test {
    let asset = vid('a');
    let mask =
        format!("![[asset:{asset}|ir-mask=11111111-1111-4111-8111-111111111111,0.1,0.1,0.2,0.2]]");
    let anchor = json!({"quote": "q", "prefix": "p", "suffix": "s", "start": 0, "section": "question", "highlight": "cloze"});
    let mut original = content("图");
    original["content"] = json!(format!("题 {mask}"));
    original["anchor"] = anchor.clone();
    let mut edited = original.clone();
    edited["title"] = json!("图改");
    let c = chain(original.clone(), vec![edited.clone()])?;
    let edit = c.edits[0].clone();
    let edit_id = vid_of(&edit);
    let local = json!({"version_id": edit_id, "applied_version_id": edit_id});
    let plan = chain_call(
        &c,
        &edit,
        local,
        false,
        json!(null),
        json!(null),
        json!(null),
    )?;
    assert_eq!(plan["status"], json!("verify"));
    assert_eq!(
        verify_call(&c, &[edit_id], vec![edit], false)?["decision"],
        json!("mirror")
    );

    // 锚点忽略 nodeId，其余字段变化则拒绝。
    let mut extra_anchor = edited.clone();
    extra_anchor["anchor"]["nodeId"] = json!("ignored");
    let c_anchor = chain(original.clone(), vec![extra_anchor])?;
    let edit2 = c_anchor.edits[0].clone();
    assert_eq!(
        verify_call(&c_anchor, &[vid_of(&edit2)], vec![edit2], false)?["decision"],
        json!("mirror")
    );
    let mut start_changed = edited.clone();
    start_changed["anchor"]["start"] = json!(3);
    let c_start = chain(original.clone(), vec![start_changed])?;
    let edit_start = c_start.edits[0].clone();
    assert_eq!(
        verify_call(&c_start, &[vid_of(&edit_start)], vec![edit_start], false)?["decision"],
        json!(false)
    );
    let mut moved = original.clone();
    moved["content"] = json!("题 无图");
    moved["answer"] = json!(format!("答 {mask}"));
    moved["title"] = json!("图改");
    let c_same = chain(original.clone(), vec![moved])?;
    let edit3 = c_same.edits[0].clone();
    assert_eq!(
        verify_call(&c_same, &[vid_of(&edit3)], vec![edit3], false)?["decision"],
        json!(false)
    );
    let mut plain = original.clone();
    plain["content"] = json!("题 无图");
    plain["anchor"] = json!(null);
    let c_plain = chain(original, vec![plain])?;
    let edit4 = c_plain.edits[0].clone();
    assert_eq!(
        verify_call(&c_plain, &[vid_of(&edit4)], vec![edit4], false)?["decision"],
        json!(false)
    );
    Ok(())
}

#[test]
fn verify_rejects_forged_id_and_propagates_validation_errors() -> Test {
    let mut edited = content("原");
    edited["title"] = json!("改");
    let c = chain(content("原"), vec![edited.clone(), edited])?;
    let edit = c.edits[1].clone();
    // 版本号与链号一致但无法由内容复算。
    let forged = vid('f');
    let mut tampered = edit.clone();
    tampered["id"] = json!(forged);
    let ids = vec![forged, vid_of(&c.edits[0])];
    assert_eq!(
        verify_call(&c, &ids, vec![tampered, c.edits[0].clone()], false)?["decision"],
        json!(false)
    );
    // 非法内容版本抛出与桌面一致的校验错误。
    let mut invalid = c.edits[1].clone();
    invalid["value"]["kind"] = json!("bad");
    let err = verify_call(
        &c,
        &[vid_of(&c.edits[1]), vid_of(&c.edits[0])],
        vec![invalid, c.edits[0].clone()],
        false,
    )?;
    assert_eq!(err["decision"], json!("error"));
    assert_eq!(err["message"], json!("收到无效的卡片内容。"));
    Ok(())
}
