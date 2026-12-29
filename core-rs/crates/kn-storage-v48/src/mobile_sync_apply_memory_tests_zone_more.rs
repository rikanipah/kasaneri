//! memory 事件应用隔离测试：体系文件夹删除区间、复活与归属投影。

use super::*;

#[test]
fn system_folder_membership_availability_and_projection() -> Test {
    let (lib, dir) = fixture()?;
    insert_folder(&lib.conn, "folder:root")?;
    insert_card(&lib.conn, "card:c1", "material", "folder:root", 1)?;
    insert_card(&lib.conn, "card:c2", "material", "folder:root", 2)?;
    insert_card(&lib.conn, "card:c3", "material", "folder:root", 3)?;
    insert_system_card(&lib.conn, "card:c1", "system-folder:default", 9, None)?;
    insert_system_card(&lib.conn, "card:c2", "system-folder:default", 9, None)?;
    insert_system_card(
        &lib.conn,
        "card:c3",
        "system-folder:default",
        9,
        Some("card:c1"),
    )?;
    let t = 7_000_000i64;
    let folder_on = edge_event(
        "memory:sf-on-001",
        "system-folder:f1",
        t,
        "system_folder",
        "system-folder:f1",
        "__container__",
        "on",
        json!({"title": "分类", "parentId": null, "position": 3}),
    );
    assert_eq!(apply(&lib.conn, &folder_on)?, "applied");
    let claim_c1 = edge_event(
        "memory:sc-c1-001",
        "card:c1",
        t + 1,
        "system_card",
        "card:c1",
        "__membership__",
        "on",
        json!({"containerId": "system-folder:f1", "position": 7}),
    );
    assert_eq!(apply(&lib.conn, &claim_c1)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id || '|' || position FROM system_cards WHERE node_id='card:c1'",
            [],
        )
        .as_deref(),
        Some("system-folder:f1|7")
    );
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c3'",
            [],
        )
        .as_deref(),
        Some("system-folder:f1")
    );
    let folder_off = edge_event(
        "memory:sf-off-01",
        "system-folder:f1",
        t + 2,
        "system_folder",
        "system-folder:f1",
        "__container__",
        "off",
        json!({}),
    );
    assert_eq!(apply(&lib.conn, &folder_off)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c1'",
            [],
        )
        .as_deref(),
        Some("system-folder:default")
    );
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c3'",
            [],
        )
        .as_deref(),
        Some("system-folder:default")
    );
    let claim_c2 = edge_event(
        "memory:sc-c2-001",
        "card:c2",
        t + 3,
        "system_card",
        "card:c2",
        "__membership__",
        "on",
        json!({"containerId": "system-folder:f1"}),
    );
    assert_eq!(apply(&lib.conn, &claim_c2)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c2'",
            [],
        )
        .as_deref(),
        Some("system-folder:default")
    );
    let folder_revive = edge_event(
        "memory:sf-on-002",
        "system-folder:f1",
        t + 4,
        "system_folder",
        "system-folder:f1",
        "__container__",
        "on",
        json!({"title": "恢复", "parentId": null, "position": 3}),
    );
    assert_eq!(apply(&lib.conn, &folder_revive)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c1'",
            [],
        )
        .as_deref(),
        Some("system-folder:f1")
    );
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c3'",
            [],
        )
        .as_deref(),
        Some("system-folder:f1")
    );
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id FROM system_cards WHERE node_id='card:c2'",
            [],
        )
        .as_deref(),
        Some("system-folder:default")
    );
    let claim_c2_later = edge_event(
        "memory:sc-c2-002",
        "card:c2",
        t + 5,
        "system_card",
        "card:c2",
        "__membership__",
        "on",
        json!({"containerId": "system-folder:f1"}),
    );
    assert_eq!(apply(&lib.conn, &claim_c2_later)?, "applied");
    assert_eq!(
        opt_text(
            &lib.conn,
            "SELECT folder_id || '|' || position FROM system_cards WHERE node_id='card:c2'",
            [],
        )
        .as_deref(),
        Some("system-folder:f1|2")
    );
    cleanup(lib, &dir)
}
