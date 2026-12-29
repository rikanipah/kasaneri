use super::*;
use serde_json::json;

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn error_text(result: KnResult<Value>) -> String {
    match result {
        Err(err) => err.to_string(),
        Ok(value) => format!("预期失败却得到 {value}"),
    }
}

#[test]
fn version_ids_page_passes_cursor_and_rejects_invalid_page(
) -> Result<(), Box<dyn std::error::Error>> {
    let a = vid('a');
    let b = vid('b');
    let c = vid('c');
    let page = plan_content_version_ids(&json!({
        "after": null,
        "limit": 2,
        "rows": [{"version_id": a}, {"version_id": b}, {"version_id": c}],
    }))?;
    assert_eq!(page, json!({"ids": [a, b], "nextAfter": b}));

    let tail = plan_content_version_ids(&json!({
        "after": b,
        "limit": 2,
        "rows": [{"version_id": c}],
    }))?;
    assert_eq!(tail, json!({"ids": [c], "nextAfter": null}));

    let full = plan_content_version_ids(&json!({
        "after": null,
        "limit": 2,
        "rows": [{"version_id": a}, {"version_id": b}],
    }))?;
    assert_eq!(full["nextAfter"], Value::Null);

    for bad in [
        json!({"after": "非法参数", "limit": 2, "rows": []}),
        json!({"after": null, "limit": 0, "rows": []}),
        json!({"after": null, "limit": 201, "rows": []}),
        json!({"after": null, "limit": 1.5, "rows": []}),
        json!({
            "after": null,
            "limit": 1,
            "rows": [{"version_id": a}, {"version_id": b}, {"version_id": c}],
        }),
    ] {
        let err = error_text(plan_content_version_ids(&bad));
        assert!(err.contains(PAGE_INVALID), "{err}");
    }
    Ok(())
}

#[test]
fn list_since_normalizes_floor_and_reports_tail() -> Result<(), Box<dyn std::error::Error>> {
    let page = plan_content_list_since(&json!({
        "since": 3,
        "limit": 2,
        "rows": [
            {"version_id": "v4", "seq": 4},
            {"version_id": "v5", "seq": 5},
            {"version_id": "v6", "seq": 6},
        ],
    }))?;
    assert_eq!(
        page,
        json!({"entries": [{"id": "v4", "seq": 4}, {"id": "v5", "seq": 5}], "more": true, "lastSeq": 5})
    );

    let empty = plan_content_list_since(&json!({
        "since": -7,
        "limit": 2,
        "rows": [],
    }))?;
    assert_eq!(empty, json!({"entries": [], "more": false, "lastSeq": 0}));

    let float_floor = plan_content_list_since(&json!({
        "since": 2.5,
        "limit": 2,
        "rows": [{"version_id": "v1", "seq": 1}],
    }))?;
    assert_eq!(float_floor["lastSeq"], 1);

    let err = error_text(plan_content_list_since(
        &json!({"since": 0, "limit": 0, "rows": []}),
    ));
    assert!(err.contains(PAGE_INVALID), "{err}");
    Ok(())
}

#[test]
fn missing_versions_dedupe_in_request_order() -> Result<(), Box<dyn std::error::Error>> {
    let a = vid('a');
    let b = vid('b');
    let c = vid('c');
    let missing = plan_content_missing(&json!({
        "ids": [c, a, c, b],
        "present": [{"id": a}],
    }))?;
    assert_eq!(missing, json!([c, b]));

    let none = plan_content_missing(&json!({
        "ids": [a, a],
        "present": [{"id": a}],
    }))?;
    assert_eq!(none, json!([]));

    for bad in [
        json!({"ids": "not-array", "present": []}),
        json!({"ids": vec![a.clone(); 201], "present": []}),
        json!({"ids": ["非法参数"], "present": []}),
    ] {
        let err = error_text(plan_content_missing(&bad));
        assert!(err.contains(BATCH_INVALID), "{err}");
    }
    Ok(())
}

#[test]
fn read_versions_decodes_rows_and_origin_name() -> Result<(), Box<dyn std::error::Error>> {
    let a = vid('a');
    let rows = plan_content_read_versions(&json!({
        "ids": [a, a],
        "rows": [{
            "version_id": a,
            "node_id": "node-1",
            "parents": "[]",
            "value": "{\"title\":\"条目\",\"position\":2}",
            "created_at": 1_700_000_000_000_i64,
            "origin_name": "  \u{0001}平板 B\u{0007} ",
            "seq": 9,
        }],
    }))?;
    let list = rows.as_array().ok_or("缺少版本数组")?;
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], a);
    assert_eq!(list[0]["nodeId"], "node-1");
    assert_eq!(list[0]["parents"], json!([]));
    assert_eq!(list[0]["value"], json!({"title": "条目", "position": 2}));
    assert_eq!(list[0]["createdAt"], 1_700_000_000_000_i64);
    assert_eq!(list[0]["originDeviceName"], "平板 B");

    let minimal = plan_content_read_versions(&json!({
        "ids": [a],
        "rows": [{
            "version_id": a,
            "node_id": "node-1",
            "parents": "[]",
            "value": "null",
            "created_at": 0,
            "origin_name": null,
        }],
    }))?;
    let item = minimal
        .as_array()
        .ok_or("缺少版本数组")?
        .first()
        .ok_or("缺少版本行")?;
    assert!(item.get("createdAt").is_none());
    assert!(item.get("originDeviceName").is_none());
    assert_eq!(item["value"], Value::Null);

    let err = error_text(plan_content_read_versions(
        &json!({"ids": ["非法参数"], "rows": []}),
    ));
    assert!(err.contains(BATCH_INVALID), "{err}");
    Ok(())
}

#[test]
fn origin_device_name_trims_and_rejects_paths() {
    let normalize = super::rows::normalize_origin_device_name;
    assert_eq!(
        normalize("\u{0000} 电脑 A\u{007f} "),
        Some("电脑 A".to_owned())
    );
    assert_eq!(normalize(" \u{3000}\u{FEFF} "), None);
    assert_eq!(normalize("a/b"), None);
    assert_eq!(normalize("a\\b"), None);
    let long = format!("{}{}", "名".repeat(80), "多余");
    assert_eq!(normalize(&long), Some("名".repeat(80)));
}

#[test]
fn peer_seq_requires_same_index_and_save_validates() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(
        plan_content_peer_seq(&json!({
            "deviceId": "peer-a",
            "indexId": "idx-1",
            "row": {"index_id": "idx-1", "seq": 7},
        }))?,
        json!(7)
    );
    assert_eq!(
        plan_content_peer_seq(&json!({
            "deviceId": "peer-a",
            "indexId": "idx-2",
            "row": {"index_id": "idx-1", "seq": 7},
        }))?,
        json!(0)
    );
    assert_eq!(
        plan_content_peer_seq(&json!({"deviceId": "peer-a", "indexId": "idx-1", "row": null}))?,
        json!(0)
    );

    let write =
        plan_content_save_peer_seq(&json!({"deviceId": "peer-a", "indexId": "idx-1", "seq": 7}))?;
    assert_eq!(
        write,
        json!({"write": true, "deviceId": "peer-a", "indexId": "idx-1", "seq": 7})
    );
    for bad in [
        json!({"deviceId": "", "indexId": "idx-1", "seq": 7}),
        json!({"deviceId": "peer-a", "indexId": "", "seq": 7}),
        json!({"deviceId": "peer-a", "indexId": "idx-1", "seq": -1}),
        json!({"deviceId": "peer-a", "indexId": "idx-1", "seq": 1.5}),
        json!({"deviceId": "peer-a", "indexId": "idx-1", "seq": null}),
    ] {
        let plan = plan_content_save_peer_seq(&bad)?;
        assert_eq!(plan, json!({"write": false}));
    }
    Ok(())
}
