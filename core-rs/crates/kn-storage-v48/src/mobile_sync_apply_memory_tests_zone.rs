//! memory 事件应用隔离测试：直属父边、牌组容器与容器成环。

use super::*;

#[test]
fn system_card_parent_applies_projects_and_guards_cycles() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:p", "material", "folder:root", 0)?;
    insert_card(&lib.conn, "card:c", "material", "folder:root", 1)?;
    insert_card(&lib.conn, "card:o", "topic", "folder:root", 2)?;
    lib.conn.execute(
        "INSERT INTO system_folders(id,parent_id,title,position,created_at,updated_at) VALUES('system-folder:alpha',NULL,'分类',0,0,0)",
        [],
    )?;
    insert_system_card(&lib.conn, "card:p", "system-folder:alpha", 0, None)?;
    insert_system_card(&lib.conn, "card:c", "system-folder:default", 1, None)?;
    insert_system_card(&lib.conn, "card:o", "system-folder:default", 2, None)?;
    let t = 4_000_000i64;
    let attach = edge_event(
        "memory:parent-on-01",
        "card:c",
        t,
        "system_card_parent",
        "card:c",
        "card:p",
        "on",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &attach)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT parent_card_id || '|' || folder_id FROM system_cards WHERE node_id='card:c'",
            [],
        )
        .as_deref(),
        Some("card:p|system-folder:alpha")
    );
    let detach = edge_event(
        "memory:parent-off-1",
        "card:c",
        t + 10,
        "system_card_parent",
        "card:c",
        "card:p",
        "off",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &detach)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT COALESCE(parent_card_id,'-') || '|' || folder_id FROM system_cards WHERE node_id='card:c'",
            [],
        )
        .as_deref(),
        Some("-|system-folder:alpha")
    );
    assert_eq!(apply(&lib.conn, &attach)?, "skipped");

    let reattach = edge_event(
        "memory:parent-on-02",
        "card:c",
        t + 15,
        "system_card_parent",
        "card:c",
        "card:p",
        "on",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &reattach)?, "applied");
    let cycle = edge_event(
        "memory:parent-cyc-1",
        "card:p",
        t + 20,
        "system_card_parent",
        "card:p",
        "card:c",
        "on",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &cycle)?, "skipped");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT COALESCE(parent_card_id,'-') FROM system_cards WHERE node_id='card:p'",
            [],
        )
        .as_deref(),
        Some("-")
    );
    let non_material = edge_event(
        "memory:parent-topic",
        "card:c",
        t + 30,
        "system_card_parent",
        "card:c",
        "card:o",
        "on",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &non_material)?, "skipped");
    let missing = edge_event(
        "memory:parent-miss",
        "card:c",
        t + 40,
        "system_card_parent",
        "card:c",
        "card:missing",
        "on",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &missing)?, "deferred");
    cleanup(lib, &dir)
}

#[test]
fn review_zone_containers_memberships_and_removal() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:r1", "cloze", "folder:root", 0)?;
    insert_card(&lib.conn, "card:r2", "cloze", "folder:root", 1)?;
    insert_review_card(&lib.conn, "card:r1")?;
    insert_review_card(&lib.conn, "card:r2")?;
    let t = 5_000_000i64;
    let create_d1 = edge_event(
        "memory:zone-d1-on",
        "review-deck:d1",
        t,
        "review_deck",
        "review-deck:d1",
        "__container__",
        "on",
        json!({"title": "牌组", "parentId": null, "position": 5}),
    );
    assert_eq!(apply(&lib.conn, &create_d1)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT title || '|' || position || '|' || COALESCE(deleted_at,'-') FROM review_decks WHERE id='review-deck:d1'",
            [],
        )
        .as_deref(),
        Some("牌组|5|-")
    );
    let claim_r1 = edge_event(
        "memory:zone-r1-on",
        "card:r1",
        t + 1,
        "review_deck_card",
        "card:r1",
        "__membership__",
        "on",
        json!({"containerId": "review-deck:d1", "position": 2}),
    );
    assert_eq!(apply(&lib.conn, &claim_r1)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT review_deck_id FROM review_cards WHERE node_id='card:r1'",
            [],
        )
        .as_deref(),
        Some("review-deck:d1")
    );
    let claim_missing = edge_event(
        "memory:zone-r2-on",
        "card:r2",
        t + 2,
        "review_deck_card",
        "card:r2",
        "__membership__",
        "on",
        json!({"containerId": "review-deck:missing"}),
    );
    assert_eq!(apply(&lib.conn, &claim_missing)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT review_deck_id FROM review_cards WHERE node_id='card:r2'",
            [],
        )
        .as_deref(),
        Some("review-deck:default")
    );
    let early_claim = edge_event(
        "memory:zone-r2-d2",
        "card:r2",
        t + 3,
        "review_deck_card",
        "card:r2",
        "__membership__",
        "on",
        json!({"containerId": "review-deck:d2"}),
    );
    assert_eq!(apply(&lib.conn, &early_claim)?, "applied");
    let create_d2 = edge_event(
        "memory:zone-d2-on",
        "review-deck:d2",
        t + 4,
        "review_deck",
        "review-deck:d2",
        "__container__",
        "on",
        json!({"title": "后到", "parentId": null, "position": 6}),
    );
    assert_eq!(apply(&lib.conn, &create_d2)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT review_deck_id FROM review_cards WHERE node_id='card:r2'",
            [],
        )
        .as_deref(),
        Some("review-deck:d2")
    );
    lib.conn.execute(
        "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES('review-deck:d1','{}',1)",
        [],
    )?;
    let remove_d1 = edge_event(
        "memory:zone-d1-off",
        "review-deck:d1",
        t + 5,
        "review_deck",
        "review-deck:d1",
        "__container__",
        "off",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &remove_d1)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT review_deck_id FROM review_cards WHERE node_id='card:r1'",
            [],
        )
        .as_deref(),
        Some("review-deck:default")
    );
    assert_eq!(
        scalar_i64(
            &lib.conn,
            "SELECT count(*) FROM review_decks WHERE id='review-deck:d1' AND deleted_at IS NOT NULL",
            [],
        ),
        1
    );
    assert_eq!(
        scalar_i64(&lib.conn, "SELECT count(*) FROM deck_settings", []),
        0
    );

    let claim_a = edge_event(
        "memory:claim-a",
        "card:r1",
        t + 10,
        "review_deck_card",
        "card:r1",
        "__membership__",
        "on",
        json!({"containerId": "review-deck:default"}),
    );
    let claim_z = edge_event(
        "memory:claim-z",
        "card:r1",
        t + 10,
        "review_deck_card",
        "card:r1",
        "__membership__",
        "on",
        json!({"containerId": "review-deck:d2"}),
    );
    assert_eq!(apply(&lib.conn, &claim_a)?, "applied");
    assert_eq!(apply(&lib.conn, &claim_z)?, "applied");
    assert_eq!(apply(&lib.conn, &claim_a)?, "skipped");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT review_deck_id FROM review_cards WHERE node_id='card:r1'",
            [],
        )
        .as_deref(),
        Some("review-deck:d2")
    );
    cleanup(lib, &dir)
}

#[test]
fn zone_container_cycle_is_cut_and_recorded() -> Test {
    let (lib, dir) = fixture()?;
    let t = 6_000_000i64;
    let create_a = edge_event(
        "memory:cyc-a-on",
        "review-deck:d1",
        t,
        "review_deck",
        "review-deck:d1",
        "__container__",
        "on",
        json!({"title": "A", "parentId": null, "position": 1}),
    );
    let create_b = edge_event(
        "memory:cyc-b-on",
        "review-deck:d2",
        t + 1,
        "review_deck",
        "review-deck:d2",
        "__container__",
        "on",
        json!({"title": "B", "parentId": null, "position": 2}),
    );
    assert_eq!(apply(&lib.conn, &create_a)?, "applied");
    assert_eq!(apply(&lib.conn, &create_b)?, "applied");
    let move_a = edge_event(
        "memory:cyc-a-mv",
        "review-deck:d1",
        t + 2,
        "review_deck",
        "review-deck:d1",
        "__container__",
        "on",
        json!({"title": "A", "parentId": "review-deck:d2", "position": 1}),
    );
    assert_eq!(apply(&lib.conn, &move_a)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT parent_id FROM review_decks WHERE id='review-deck:d1'",
            [],
        )
        .as_deref(),
        Some("review-deck:d2")
    );
    let move_b = edge_event(
        "memory:cyc-b-mv",
        "review-deck:d2",
        t + 3,
        "review_deck",
        "review-deck:d2",
        "__container__",
        "on",
        json!({"title": "B", "parentId": "review-deck:d1", "position": 2}),
    );
    assert_eq!(apply(&lib.conn, &move_b)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT COALESCE(parent_id,'-') FROM review_decks WHERE id='review-deck:d2'",
            [],
        )
        .as_deref(),
        Some("-")
    );
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT parent_id FROM review_decks WHERE id='review-deck:d1'",
            [],
        )
        .as_deref(),
        Some("review-deck:d2")
    );
    let recorded = lib.conn.query_row(
        "SELECT event_id,payload,updated_at FROM memory_events
         WHERE scope='review_deck' AND a_id='review-deck:d2' AND b_id='__container__' AND state='on'
           AND event_id<>'memory:cyc-b-on' ORDER BY updated_at DESC LIMIT 1",
        [],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        },
    )?;
    assert!(recorded.0.starts_with("memory:"));
    assert_eq!(recorded.0.len(), 71);
    assert_eq!(
        recorded.1,
        "{\"title\":\"B\",\"parentId\":null,\"position\":2}"
    );
    assert!(recorded.2 > t + 3);
    cleanup(lib, &dir)
}
