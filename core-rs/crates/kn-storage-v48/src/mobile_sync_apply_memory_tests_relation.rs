//! memory 事件应用隔离测试：关联、先修与端点待决。

use super::*;

#[test]
fn relation_and_prerequisite_events_apply_once() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:a", "cloze", "folder:root", 0)?;
    insert_card(&lib.conn, "card:b", "cloze", "folder:root", 1)?;
    let t = 1_000_000i64;
    let on = edge_event(
        "memory:rel-on-001",
        "card:b",
        t,
        "relation",
        "card:b",
        "card:a",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT parent_id || '|' || child_id || '|' || kind || '|' || COALESCE(related_role,'-') FROM card_relations",
            [],
        )
        .as_deref(),
        Some("card:a|card:b|related|-")
    );
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT payload FROM memory_events WHERE event_id='memory:rel-on-001'",
            [],
        )
        .as_deref(),
        Some("{\"kind\":\"related\"}")
    );
    assert_eq!(
        scalar_i64(
            &lib.conn,
            "SELECT updated_at FROM memory_events WHERE event_id='memory:rel-on-001'",
            [],
        ),
        t
    );
    assert_eq!(apply(&lib.conn, &on)?, "skipped");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM memory_events", []),
        1
    );

    let off = edge_event(
        "memory:rel-off-01",
        "card:b",
        t + 10,
        "relation",
        "card:b",
        "card:a",
        "off",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &off)?, "applied");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM memory_events", []),
        2
    );

    let pre_on = edge_event(
        "memory:pre-on-001",
        "card:a",
        t + 20,
        "prerequisite",
        "card:a",
        "card:b",
        "on",
        json!({"mode": "require", "origin": "manual"}),
    );
    assert_eq!(apply(&lib.conn, &pre_on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT prerequisite_id || '|' || dependent_id || '|' || mode || '|' || origin FROM card_dependency_overrides",
            [],
        )
        .as_deref(),
        Some("card:b|card:a|require|manual")
    );
    let pre_ignore = edge_event(
        "memory:pre-on-002",
        "card:a",
        t + 30,
        "prerequisite",
        "card:a",
        "card:b",
        "on",
        json!({"mode": "ignore", "origin": "tree"}),
    );
    assert_eq!(apply(&lib.conn, &pre_ignore)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT mode || '|' || origin FROM card_dependency_overrides",
            [],
        )
        .as_deref(),
        Some("ignore|tree")
    );
    let pre_off = edge_event(
        "memory:pre-off-01",
        "card:a",
        t + 40,
        "prerequisite",
        "card:a",
        "card:b",
        "off",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &pre_off)?, "applied");
    assert_eq!(
        scalar_i64(
            &lib.conn,
            "SELECT count(*) FROM card_dependency_overrides",
            []
        ),
        0
    );

    let sib_on = edge_event(
        "memory:sib-on-001",
        "card:b",
        t + 50,
        "sibling",
        "card:b",
        "card:a",
        "on",
        json!({"kind": "sibling"}),
    );
    assert_eq!(apply(&lib.conn, &sib_on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT parent_id || '|' || child_id || '|' || kind FROM card_relations",
            [],
        )
        .as_deref(),
        Some("card:a|card:b|sibling")
    );
    let sib_off = edge_event(
        "memory:sib-off-01",
        "card:b",
        t + 60,
        "sibling",
        "card:b",
        "card:a",
        "off",
        json!({"kind": "sibling"}),
    );
    assert_eq!(apply(&lib.conn, &sib_off)?, "applied");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn invalid_memory_ops_skip_without_side_effects() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:a", "cloze", "folder:root", 0)?;
    insert_card(&lib.conn, "card:b", "cloze", "folder:root", 1)?;
    lib.conn.execute(
        "INSERT INTO retired_memory_events(event_id) VALUES('memory:retired-01')",
        [],
    )?;
    let t = 2_000_000i64;
    let retired = edge_event(
        "memory:retired-01",
        "card:a",
        t,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &retired)?, "skipped");
    let mismatch = edge_event(
        "memory:mismatch-01",
        "card:b",
        t,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &mismatch)?, "skipped");
    let bad_role = edge_event(
        "memory:bad-role-01",
        "card:a",
        t,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related", "role": "x"}),
    );
    assert_eq!(apply(&lib.conn, &bad_role)?, "skipped");
    let bad_mode = edge_event(
        "memory:bad-mode-01",
        "card:a",
        t,
        "prerequisite",
        "card:a",
        "card:b",
        "on",
        json!({"mode": "x"}),
    );
    assert_eq!(apply(&lib.conn, &bad_mode)?, "skipped");
    let bad_sibling = memory_op(
        "memory:bad-sib-01",
        "card:a",
        t,
        json!({"scope": "sibling", "a": "card:a", "b": "card:b", "state": "on", "payload": {"kind": "related"}}),
    );
    assert_eq!(apply(&lib.conn, &bad_sibling)?, "skipped");
    let null_payload = memory_op(
        "memory:null-pay-01",
        "card:a",
        t,
        json!({"scope": "relation", "a": "card:a", "b": "card:b", "state": "on", "payload": null}),
    );
    assert_eq!(apply(&lib.conn, &null_payload)?, "skipped");
    let zero_at = edge_event(
        "memory:zero-at-01",
        "card:a",
        0,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &zero_at)?, "skipped");
    let broken_json = json!({
        "id": "memory:broken-01",
        "kind": "memory",
        "nodeId": "card:a",
        "reviewedAt": t,
        "afterState": "{not json"
    });
    assert_eq!(apply(&lib.conn, &broken_json)?, "skipped");
    let same_end = edge_event(
        "memory:same-end-01",
        "card:a",
        t,
        "relation",
        "card:a",
        "card:a",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &same_end)?, "skipped");
    let wrong_prefix = edge_event(
        "memory:wrong-pre-1",
        "card:a",
        t,
        "review_deck_card",
        "card:a",
        "__membership__",
        "on",
        json!({"containerId": "system-folder:x"}),
    );
    assert_eq!(apply(&lib.conn, &wrong_prefix)?, "skipped");
    let default_off = edge_event(
        "memory:default-off",
        "review-deck:default",
        t,
        "review_deck",
        "review-deck:default",
        "__container__",
        "off",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &default_off)?, "skipped");
    let default_bad_pos = edge_event(
        "memory:default-pos",
        "review-deck:default",
        t,
        "review_deck",
        "review-deck:default",
        "__container__",
        "on",
        json!({"title": "默认", "parentId": null, "position": 1}),
    );
    assert_eq!(apply(&lib.conn, &default_bad_pos)?, "skipped");
    let unknown_scope = edge_event(
        "memory:unknown-sc",
        "card:a",
        t,
        "unknown",
        "card:a",
        "card:b",
        "on",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &unknown_scope)?, "skipped");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM memory_events", []),
        0
    );
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );
    cleanup(lib, &dir)
}

#[test]
fn missing_endpoint_defers_and_purged_endpoint_is_discarded() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:a", "cloze", "folder:root", 0)?;
    let t = 3_000_000i64;
    let waiting = edge_event(
        "memory:wait-on-01",
        "card:a",
        t,
        "relation",
        "card:a",
        "card:missing",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &waiting)?, "deferred");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM memory_events", []),
        0
    );
    lib.conn.execute(
        "INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,purged_at) VALUES('card:missing',1,NULL,'cloze','已清除',2)",
        [],
    )?;
    assert_eq!(apply(&lib.conn, &waiting)?, "skipped");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT node_id FROM sync_discarded_events WHERE event_id='memory:wait-on-01'",
            [],
        )
        .as_deref(),
        Some("card:missing")
    );
    lib.conn.execute(
        "INSERT INTO sync_content_pending(node_id) VALUES('card:missing')",
        [],
    )?;
    let pending = edge_event(
        "memory:wait-on-02",
        "card:a",
        t + 1,
        "relation",
        "card:a",
        "card:missing",
        "on",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &pending)?, "deferred");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM memory_events", []),
        0
    );
    cleanup(lib, &dir)
}
