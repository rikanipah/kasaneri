//! 附件分块纯计划单测：字段与 base64 校验、偏移推进、续传/完成校验与读取分块。
use super::*;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn chunk(filename: &str, mime: &str, size: i64, offset: i64, data: &str) -> Value {
    json!({
        "filename": filename,
        "mime": mime,
        "size": size,
        "offset": offset,
        "data": data,
    })
}

#[test]
fn dispatcher_routes_asset_ops_only() -> Test {
    let id = vid('a');
    assert!(plan_content_assets_op("planContentAssetResume", &json!({"id": id})).is_some());
    assert!(plan_content_assets_op("planContentAssetReceive", &json!({"id": id})).is_some());
    assert!(plan_content_assets_op("planContentAssetVerify", &json!({"id": id})).is_some());
    assert!(plan_content_assets_op("planContentAssetRead", &json!({"id": id})).is_some());
    assert!(plan_content_assets_op("planContentAssetOther", &json!({})).is_none());
    Ok(())
}

#[test]
fn receive_validates_chunk_fields_and_encoding() -> Test {
    let id = vid('a');
    let good = json!({"id": id, "chunk": chunk("a.bin", "application/octet-stream", 1, 0, "AQ==")});
    let invalid_cases = [
        json!({"id": "bad", "chunk": chunk("a.bin", "image/png", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": Value::Null}),
        json!({"id": id, "chunk": chunk("", "image/png", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a/b", "image/png", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a\\b", "image/png", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a\u{0}b", "image/png", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk(&"a".repeat(256), "image/png", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a.bin", "image", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a.bin", "image/png\nx", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a.bin", "image/png\n", 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a.bin", &format!("a/{}", "b".repeat(126)), 1, 0, "AQ==")}),
        json!({"id": id, "chunk": chunk("a.bin", "image/png", -1, 0, "AQ==")}),
        json!({"id": id, "chunk": {"filename": "a.bin", "mime": "image/png", "size": 1.5, "offset": 0, "data": "AQ=="}}),
        json!({"id": id, "chunk": chunk("a.bin", "image/png", 1, -1, "AQ==")}),
        json!({"id": id, "chunk": chunk("a.bin", "image/png", 1, 2, "AQ==")}),
        json!({"id": id, "chunk": {"filename": "a.bin", "mime": "image/png", "size": 1, "offset": 0, "data": 5}}),
        json!({"id": id, "chunk": chunk("a.bin", "image/png", 1, 0, &"A".repeat(MAX_DATA_CHARS + 1))}),
    ];
    for case in invalid_cases {
        assert_eq!(
            plan_content_asset_receive(&case)?,
            json!({"ok": false, "reason": "invalidChunk", "clear": false}),
            "{case}"
        );
    }
    let upper = json!({"id": id, "chunk": chunk("a.bin", "IMAGE/PNG", 1, 0, "AQ==")});
    assert_eq!(plan_content_asset_receive(&upper)?["action"], "start");
    let folded = json!({"id": id, "chunk": chunk("a.bin", "\u{212A}mage/png", 1, 0, "AQ==")});
    assert_eq!(plan_content_asset_receive(&folded)?["action"], "start");
    let rejected = plan_content_asset_receive(&good)?;
    assert_eq!(rejected["ok"], true);
    assert_eq!(rejected["nextOffset"], 1);
    assert_eq!(rejected["done"], true);
    assert_eq!(rejected["verify"], "digest");
    Ok(())
}

#[test]
fn receive_rejects_non_canonical_or_mismatched_base64() -> Test {
    let id = vid('a');
    for data in ["AQ", "AR==", "A===", "AQ==\n", "AQ=A", "_-=="] {
        let args = json!({"id": id, "chunk": chunk("a.bin", "image/png", 1, 0, data)});
        assert_eq!(
            plan_content_asset_receive(&args)?,
            json!({"ok": false, "reason": "badLength", "clear": false}),
            "{data}"
        );
    }
    let short = json!({"id": id, "chunk": chunk("a.bin", "image/png", 2, 0, "AQ==")});
    assert_eq!(plan_content_asset_receive(&short)?["reason"], "badLength");
    let empty_nonzero = json!({"id": id, "chunk": chunk("a.bin", "image/png", 1, 0, "")});
    assert_eq!(
        plan_content_asset_receive(&empty_nonzero)?["reason"],
        "badLength"
    );
    let zero = json!({"id": id, "chunk": chunk("a.bin", "image/png", 0, 0, "")});
    let plan = plan_content_asset_receive(&zero)?;
    assert_eq!(plan["action"], "start");
    assert_eq!(plan["nextOffset"], 0);
    assert_eq!(plan["done"], true);
    let padded = json!({"id": id, "chunk": chunk("a.bin", "image/png", 2, 0, "AQI=")});
    assert_eq!(plan_content_asset_receive(&padded)?["ok"], true);
    Ok(())
}

#[test]
fn receive_advances_offset_across_chunks_and_resume() -> Test {
    let id = vid('a');
    let size = CHUNK_SIZE as i64 + 2;
    let data = format!("{}AA==", "A".repeat(MAX_DATA_CHARS - 4));
    let first = json!({"id": id, "chunk": chunk("a.bin", "image/png", size, 0, &data)});
    let plan = plan_content_asset_receive(&first)?;
    assert_eq!(plan["action"], "start");
    assert_eq!(plan["nextOffset"], CHUNK_SIZE as i64);
    assert_eq!(plan["done"], false);
    assert_eq!(plan["verify"], Value::Null);

    let transfer = json!({
        "offset": CHUNK_SIZE as i64,
        "size": size,
        "filename": "a.bin",
        "mime": "image/png",
        "hasHash": true,
    });
    let tail = json!({"id": id, "chunk": chunk("a.bin", "image/png", size, CHUNK_SIZE as i64, "AQI="), "transfer": transfer});
    let done = plan_content_asset_receive(&tail)?;
    assert_eq!(done["action"], "append");
    assert_eq!(done["nextOffset"], size);
    assert_eq!(done["done"], true);
    assert_eq!(done["verify"], "digest");

    let mismatched = json!({"id": id, "chunk": chunk("a.bin", "image/png", size, CHUNK_SIZE as i64, "AQI="), "transfer": {"offset": 0, "size": size, "filename": "a.bin", "mime": "image/png", "hasHash": true}});
    assert_eq!(
        plan_content_asset_receive(&mismatched)?,
        json!({"ok": false, "reason": "changed", "clear": false})
    );

    let meta = json!({"filename": "a.bin", "mime": "image/png", "size": size, "offset": CHUNK_SIZE as i64, "updatedAt": 1});
    let resume = json!({"id": id, "chunk": chunk("a.bin", "image/png", size, CHUNK_SIZE as i64, "AQI="), "meta": meta, "partialExists": true});
    let resumed = plan_content_asset_receive(&resume)?;
    assert_eq!(resumed["action"], "resume");
    assert_eq!(resumed["verify"], "file");
    let missing = json!({"id": id, "chunk": chunk("a.bin", "image/png", size, CHUNK_SIZE as i64, "AQI="), "meta": meta, "partialExists": false});
    assert_eq!(
        plan_content_asset_receive(&missing)?,
        json!({"ok": false, "reason": "changed", "clear": true})
    );
    let changed_name = json!({"id": id, "chunk": chunk("b.bin", "image/png", size, CHUNK_SIZE as i64, "AQI="), "meta": meta, "partialExists": true});
    assert_eq!(
        plan_content_asset_receive(&changed_name)?["reason"],
        "changed"
    );
    Ok(())
}

#[test]
fn resume_plan_covers_expiry_file_state_and_offsets() -> Test {
    let id = vid('a');
    let meta = json!({"filename": "a.bin", "mime": "image/png", "size": 10, "offset": 4, "updatedAt": 1_000});
    let none = plan_content_asset_resume(
        &json!({"id": "bad", "now": 2_000, "meta": meta, "file": {"isFile": true, "size": 4}}),
    )?;
    assert_eq!(none["action"], "none");
    let falsy = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": 0, "file": {"isFile": true, "size": 4}}),
    )?;
    assert_eq!(falsy["action"], "none");
    let expired = plan_content_asset_resume(
        &json!({"id": id, "now": 1_000 + 604_800_001_i64, "meta": meta, "file": {"isFile": true, "size": 4}}),
    )?;
    assert_eq!(expired["action"], "clear");
    let missing =
        plan_content_asset_resume(&json!({"id": id, "now": 2_000, "meta": meta, "file": null}))?;
    assert_eq!(missing["action"], "clear");
    let not_file = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": meta, "file": {"isFile": false, "size": 4}}),
    )?;
    assert_eq!(not_file["action"], "clear");
    let full = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": meta, "file": {"isFile": true, "size": 10}}),
    )?;
    assert_eq!(full["action"], "hash");
    let bad_offset = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": meta, "file": {"isFile": true, "size": 5}}),
    )?;
    assert_eq!(bad_offset["action"], "clear");
    let too_big = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": meta, "file": {"isFile": true, "size": 11}}),
    )?;
    assert_eq!(too_big["action"], "clear");
    let resume = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": meta, "file": {"isFile": true, "size": 4}}),
    )?;
    assert_eq!(resume, json!({"action": "resume", "offset": 4, "size": 10}));
    let loose = plan_content_asset_resume(
        &json!({"id": id, "now": 2_000, "meta": {"size": "10", "offset": 4, "updatedAt": 1_000}, "file": {"isFile": true, "size": 4}}),
    )?;
    assert_eq!(loose, json!({"action": "resume", "offset": 4, "size": 10}));
    Ok(())
}

#[test]
fn verify_and_read_plans_match_contract() -> Test {
    let id = vid('a');
    assert_eq!(
        plan_content_asset_verify(&json!({"id": id, "digest": id}))?,
        json!({"ok": true})
    );
    assert_eq!(
        plan_content_asset_verify(&json!({"id": id, "digest": vid('b')}))?,
        json!({"ok": false})
    );
    assert_eq!(
        plan_content_asset_verify(
            &json!({"id": vid('a').to_uppercase(), "digest": vid('a').to_uppercase()})
        )?,
        json!({"ok": false})
    );
    assert_eq!(
        plan_content_asset_verify(&json!({"id": id}))?,
        json!({"ok": false})
    );

    assert_eq!(
        plan_content_asset_read(&json!({"offset": 0, "size": 10}))?,
        json!({"ok": true, "length": 10})
    );
    assert_eq!(
        plan_content_asset_read(&json!({"offset": 10, "size": 10}))?,
        json!({"ok": true, "length": 0})
    );
    let big = CHUNK_SIZE as i64 + 5;
    assert_eq!(
        plan_content_asset_read(&json!({"offset": 0, "size": big}))?,
        json!({"ok": true, "length": CHUNK_SIZE as i64})
    );
    assert_eq!(
        plan_content_asset_read(&json!({"offset": 1, "size": big}))?,
        json!({"ok": true, "length": CHUNK_SIZE as i64})
    );
    for bad in [
        json!({"offset": -1, "size": 10}),
        json!({"offset": 11, "size": 10}),
        json!({"offset": 1.5, "size": 10}),
        json!({"offset": "0", "size": 10}),
        json!({"size": 10}),
        json!({"offset": 0, "size": -1}),
    ] {
        assert_eq!(
            plan_content_asset_read(&bad)?,
            json!({"ok": false}),
            "{bad}"
        );
    }
    Ok(())
}
