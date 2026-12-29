//! memory 事件应用隔离测试：定向关联投影、锚点校验与旧转换槽位。

use super::*;

#[test]
fn directed_roles_memory_projection_and_anchor_validation() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:a", "cloze", "folder:root", 0)?;
    insert_card(&lib.conn, "card:b", "cloze", "folder:root", 1)?;
    let t = 8_000_000i64;
    let mem_on = edge_event(
        "memory:mem-on-001",
        "card:a",
        t,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "memory"}),
    );
    assert_eq!(apply(&lib.conn, &mem_on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT kind || '|' || COALESCE(related_role,'-') FROM card_relations WHERE parent_id='card:a' AND child_id='card:b'",
            [],
        )
        .as_deref(),
        Some("related|child")
    );
    let mem_off = edge_event(
        "memory:mem-off-01",
        "card:a",
        t + 10,
        "relation",
        "card:a",
        "card:b",
        "off",
        json!({"kind": "memory"}),
    );
    assert_eq!(apply(&lib.conn, &mem_off)?, "applied");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );

    let role_on = edge_event(
        "memory:rel-role-01",
        "card:a",
        t + 20,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related", "role": "parent"}),
    );
    assert_eq!(apply(&lib.conn, &role_on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT related_role FROM card_relations WHERE parent_id='card:a' AND child_id='card:b'",
            [],
        )
        .as_deref(),
        Some("parent")
    );
    let role_off = edge_event(
        "memory:rel-role-02",
        "card:a",
        t + 30,
        "relation",
        "card:a",
        "card:b",
        "off",
        json!({"kind": "related"}),
    );
    assert_eq!(apply(&lib.conn, &role_off)?, "applied");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );

    let bad_source = edge_event(
        "memory:anchor-bad1",
        "card:a",
        t + 35,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related", "sourceId": "card:other", "anchor": {"highlight": "related", "quote": "q", "prefix": "", "suffix": ""}}),
    );
    assert_eq!(apply(&lib.conn, &bad_source)?, "skipped");
    let bad_range = edge_event(
        "memory:anchor-bad2",
        "card:a",
        t + 36,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related", "sourceId": "card:a", "anchor": {"highlight": "related", "quote": "q", "prefix": "", "suffix": "", "start": -1}}),
    );
    assert_eq!(apply(&lib.conn, &bad_range)?, "skipped");
    let anchor_on = edge_event(
        "memory:anchor-ok-1",
        "card:a",
        t + 40,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({
            "kind": "related",
            "role": "child",
            "sourceId": "card:a",
            "anchor": {"highlight": "related", "quote": "q", "prefix": "p", "suffix": "s", "start": 0, "ranges": [{"start": 0, "end": 1}]}
        }),
    );
    assert_eq!(apply(&lib.conn, &anchor_on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT source_id || '|' || related_role || '|' || anchor FROM card_relations WHERE parent_id='card:a' AND child_id='card:b'",
            [],
        )
        .as_deref(),
        Some("card:a|child|{\"highlight\":\"related\",\"quote\":\"q\",\"prefix\":\"p\",\"suffix\":\"s\",\"start\":0,\"ranges\":[{\"start\":0,\"end\":1}]}")
    );
    cleanup(lib, &dir)
}

#[test]
fn legacy_converted_slot_and_temporary_removal() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:a", "cloze", "folder:root", 0)?;
    insert_card(&lib.conn, "card:b", "cloze", "folder:root", 1)?;
    let t = 9_000_000i64;
    let legacy_on = edge_event(
        "memory:v48:legacy-1",
        "card:a",
        t,
        "relation",
        "card:a",
        "card:b",
        "on",
        json!({"kind": "related", "role": "child"}),
    );
    assert_eq!(apply(&lib.conn, &legacy_on)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT related_role FROM card_relations WHERE parent_id='card:a' AND child_id='card:b'",
            [],
        )
        .as_deref(),
        Some("child")
    );
    let legacy_off = edge_event(
        "memory:v48:legacy-2",
        "card:a",
        t + 10,
        "relation",
        "card:a",
        "card:b",
        "off",
        json!({"kind": "related", "role": "child"}),
    );
    assert_eq!(apply(&lib.conn, &legacy_off)?, "applied");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );

    insert_card(&lib.conn, "card:c", "cloze", "folder:root", 2)?;
    insert_card(&lib.conn, "card:d", "cloze", "folder:root", 3)?;
    lib.conn.execute(
        "INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
         VALUES('memory:v48:slot-on','relation','card:c','card:d','on','{\"kind\":\"related\",\"role\":\"child\"}',?1,?1)",
        [t],
    )?;
    lib.conn.execute(
        "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES('card:c','card:d','related','child')",
        [],
    )?;
    lib.conn.execute(
        "INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
         VALUES('memory:slot-off','relation','card:d','card:c','off','{\"kind\":\"related\"}',?1,?1)",
        [t + 5],
    )?;
    let reverse_off = edge_event(
        "memory:rev-off-01",
        "card:d",
        t + 10,
        "relation",
        "card:d",
        "card:c",
        "off",
        json!({"kind": "related", "reverseSlot": true}),
    );
    assert_eq!(apply(&lib.conn, &reverse_off)?, "applied");
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM card_relations", []),
        0
    );
    assert_eq!(
        scalar_i64(
            &lib.conn,
            "SELECT count(*) FROM memory_events WHERE event_id='memory:rev-off-01'",
            [],
        ),
        1
    );
    cleanup(lib, &dir)
}
