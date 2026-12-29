//! 移动端容器新增/重命名/移动与三区卡片移动单元测试。
use crate::connection::LibraryConn;
use crate::invariants::assert_all_db_invariants;
use crate::mobile::call;
use crate::mobile_zone::next_unique_name;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;
const NOW: i64 = 1_700_000_000_000;
const NP: &str = "SELECT parent_id FROM nodes WHERE id=?1";
const NF: &str = "SELECT folder_id FROM nodes WHERE id=?1";
const NR: &str = "SELECT revision FROM nodes WHERE id=?1";
const RD: &str = "SELECT review_deck_id FROM review_cards WHERE node_id=?1";
const RR: &str = "SELECT revision FROM review_cards WHERE node_id=?1";
const SP: &str = "SELECT parent_card_id FROM system_cards WHERE node_id=?1";
const SF: &str = "SELECT folder_id FROM system_cards WHERE node_id=?1";

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-mobile-zone-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn err(res: KnResult<Value>) -> String {
    match res {
        Err(KnError::InvalidInput(msg)) => msg,
        other => format!("非预期结果：{other:?}"),
    }
}

fn ok_inv(db: &Connection) -> TR<()> {
    let report = assert_all_db_invariants(db)?;
    assert!(report.ok, "不变量违规：{:?}", report.violations);
    Ok(())
}

fn create_call(db: &mut Connection, z: &str, p: Option<&str>, t: &str) -> KnResult<Value> {
    call(
        db,
        "mobileZoneCreate",
        json!({"zone": z, "parentId": p, "title": t, "now": NOW}),
    )
}

fn create(db: &mut Connection, zone: &str, parent: Option<&str>, title: &str) -> TR<String> {
    let res = create_call(db, zone, parent, title)?;
    assert_eq!(res["ok"], true);
    Ok(res["id"].as_str().ok_or("缺少 id")?.to_owned())
}

fn rename(db: &mut Connection, z: &str, i: &str, t: &str) -> KnResult<Value> {
    call(
        db,
        "mobileZoneRename",
        json!({"zone": z, "id": i, "title": t, "now": NOW}),
    )
}

fn save(db: &mut Connection, id: &str, kind: &str, folder: &str, extra: Value) -> TR<()> {
    let mut args = json!({"id": id, "kind": kind, "title": id, "parentId": folder, "folderId": folder, "tags": [], "updatedAt": NOW});
    if let (Some(dst), Some(src)) = (args.as_object_mut(), extra.as_object()) {
        dst.extend(src.clone());
    }
    call(db, "mobileCardSave", args)?;
    Ok(())
}

fn mvt(
    db: &mut Connection,
    zone: &str,
    id: &str,
    target: Option<&str>,
    mode: &str,
) -> KnResult<Value> {
    call(
        db,
        "mobileMoveNode",
        json!({"zone": zone, "id": id, "folder": false, "target": target, "mode": mode, "now": NOW}),
    )
}

fn mvf(db: &mut Connection, zone: &str, id: &str, target: Option<&str>) -> KnResult<Value> {
    call(
        db,
        "mobileMoveNode",
        json!({"zone": zone, "id": id, "folder": true, "target": target, "now": NOW}),
    )
}

fn t(db: &Connection, sql: &str, id: &str) -> TR<Option<String>> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn n(db: &Connection, sql: &str, id: &str) -> TR<i64> {
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

fn crow(db: &Connection, zone: &str, id: &str) -> TR<(Option<String>, String, i64)> {
    let sql = match zone {
        "todo" => "SELECT parent_id, title, position FROM nodes WHERE id=?1",
        "review" => "SELECT parent_id, title, position FROM review_decks WHERE id=?1",
        _ => "SELECT parent_id, title, position FROM system_folders WHERE id=?1",
    };
    Ok(db.query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?)
}

fn soft_delete(db: &Connection, zone: &str, id: &str) -> TR<()> {
    let sql = match zone {
        "todo" => "UPDATE nodes SET deleted_at=?2, updated_at=?2 WHERE id=?1",
        "review" => "UPDATE review_decks SET deleted_at=?2 WHERE id=?1",
        _ => "UPDATE system_folders SET deleted_at=?2 WHERE id=?1",
    };
    db.execute(sql, rusqlite::params![id, NOW])?;
    Ok(())
}

#[test]
fn next_unique_name_matches_desktop_rules() {
    let existing = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    assert_eq!(next_unique_name("  数学  ", &existing(&["语文"])), "数学");
    assert_eq!(next_unique_name("数学", &existing(&[])), "数学");
    assert_eq!(next_unique_name("数学", &existing(&["数学"])), "数学(2)");
    assert_eq!(
        next_unique_name("数学", &existing(&["数学", "数学(2)"])),
        "数学(3)"
    );
    assert_eq!(
        next_unique_name("数学", &existing(&["数学", "数学(3)"])),
        "数学(2)"
    );
    assert_eq!(
        next_unique_name("数学(2)", &existing(&["数学(2)"])),
        "数学(3)"
    );
    assert_eq!(
        next_unique_name("数学(2)", &existing(&["数学", "数学(2)", "数学(3)"])),
        "数学(4)"
    );
    assert_eq!(
        next_unique_name("数学(1)", &existing(&["数学(1)"])),
        "数学(2)"
    );
    assert_eq!(
        next_unique_name("数学(0)", &existing(&["数学(0)"])),
        "数学(2)"
    );
    assert_eq!(next_unique_name("(2)", &existing(&["(2)"])), "(3)");
    assert_eq!(
        next_unique_name("数学(-1)", &existing(&["数学(-1)"])),
        "数学(-1)(2)"
    );
    assert_eq!(
        next_unique_name(
            "数学(9007199254740991)",
            &existing(&["数学(9007199254740991)"])
        ),
        "数学(2)"
    );
}

#[test]
fn zone_create_and_rename_follow_unified_duplicate_name_rule() -> TR<()> {
    run(|db| {
        for zone in ["todo", "review", "system"] {
            let first = create_call(db, zone, None, "牌组")?;
            let second = create_call(db, zone, None, "牌组")?;
            let third = create_call(db, zone, None, "牌组")?;
            assert_eq!(
                (
                    first["title"].as_str(),
                    second["title"].as_str(),
                    third["title"].as_str()
                ),
                (Some("牌组"), Some("牌组(2)"), Some("牌组(3)"))
            );
            let first_id = first["id"].as_str().ok_or("缺少 id")?.to_owned();
            let second_id = second["id"].as_str().ok_or("缺少 id")?.to_owned();
            let third_id = third["id"].as_str().ok_or("缺少 id")?.to_owned();

            // 已有数字后缀从下一号继续。
            let fourth = create_call(db, zone, None, "牌组(2)")?;
            assert_eq!(fourth["title"], "牌组(4)");

            // 异父级各自独立比较。
            let child_a = create_call(db, zone, Some(&first_id), "牌组")?;
            let child_b = create_call(db, zone, Some(&second_id), "牌组")?;
            assert_eq!(child_a["title"], "牌组");
            assert_eq!(child_b["title"], "牌组");
            let child_a2 = create_call(db, zone, Some(&first_id), "牌组")?;
            assert_eq!(child_a2["title"], "牌组(2)");
            let child_a_id = child_a["id"].as_str().ok_or("缺少 id")?.to_owned();

            // 改为自身原名保持不变；改名遇到同级同名顺延。
            assert_eq!(rename(db, zone, &third_id, "牌组(3)")?["title"], "牌组(3)");
            let other = create_call(db, zone, None, "其他")?;
            let other_id = other["id"].as_str().ok_or("缺少 id")?.to_owned();
            assert_eq!(rename(db, zone, &other_id, "牌组")?["title"], "牌组(5)");
            assert_eq!(crow(db, zone, &other_id)?.1, "牌组(5)");

            // 异父级改名不与其他父级比较。
            assert_eq!(rename(db, zone, &child_a_id, "牌组")?["title"], "牌组");

            // 删除后的空号可复用。
            let gap1 = create_call(db, zone, None, "空号")?;
            let gap2 = create_call(db, zone, None, "空号")?;
            assert_eq!(gap1["title"], "空号");
            assert_eq!(gap2["title"], "空号(2)");
            let gap2_id = gap2["id"].as_str().ok_or("缺少 id")?.to_owned();
            soft_delete(db, zone, &gap2_id)?;
            let gap_reused = create_call(db, zone, None, "空号")?;
            assert_eq!(gap_reused["title"], "空号(2)");

            // 已删除容器不再参与判重。
            let gone = create_call(db, zone, None, "可复用")?;
            let gone_id = gone["id"].as_str().ok_or("缺少 id")?.to_owned();
            soft_delete(db, zone, &gone_id)?;
            let again = create_call(db, zone, None, "可复用")?;
            assert_eq!(again["title"], "可复用");

            assert_eq!(err(rename(db, zone, "missing", "x")), "对象不存在。");
            assert_eq!(err(rename(db, zone, &first_id, "  ")), "名称不能为空。");
        }
        // 卡片与文件夹同名互不影响。
        save(
            db,
            "topic-1",
            "topic",
            "folder:unfiled",
            json!({"title": "同名"}),
        )?;
        let folder = create_call(db, "todo", None, "同名")?;
        assert_eq!(folder["title"], "同名");
        ok_inv(db)
    })
}

#[test]
fn default_and_attached_containers_cannot_be_renamed() -> TR<()> {
    run(|db| {
        for (zone, default_id, message) in [
            ("todo", "folder:unfiled", "默认文件夹不能改名"),
            ("review", "review-deck:default", "默认牌组不能改名"),
            ("system", "system-folder:default", "默认体系不能改名"),
        ] {
            let before = crow(db, zone, default_id)?.1;
            assert_eq!(err(rename(db, zone, default_id, "新名字")), message);
            assert_eq!(crow(db, zone, default_id)?.1, before);
        }
        // 待办默认文件夹下直属的「日记」「恢复」同样不可改名，普通子文件夹可改名。
        for name in ["日记", "恢复"] {
            let id = create(db, "todo", Some("folder:unfiled"), name)?;
            assert_eq!(crow(db, "todo", &id)?.1, name);
            assert_eq!(err(rename(db, "todo", &id, "改名")), "默认文件夹不能改名");
            assert_eq!(crow(db, "todo", &id)?.1, name);
        }
        let normal = create(db, "todo", Some("folder:unfiled"), "普通")?;
        assert_eq!(rename(db, "todo", &normal, "已改名")?["title"], "已改名");
        // 同名「日记」不在默认文件夹下，不属于附属默认文件夹，可改名。
        let root_diary = create(db, "todo", None, "日记")?;
        assert_eq!(
            rename(db, "todo", &root_diary, "根日记")?["title"],
            "根日记"
        );
        ok_inv(db)
    })
}

#[test]
fn zone_create_and_rename_cover_three_zones() -> TR<()> {
    run(|db| {
        for zone in ["todo", "review", "system"] {
            let root = create(db, zone, None, " 根目录 ")?;
            let child = create(db, zone, Some(&root), "子目录")?;
            let second = create(db, zone, Some(&root), "子目录二")?;
            let prefix = match zone {
                "todo" => "folder:",
                "review" => "review-deck:",
                _ => "system-folder:",
            };
            assert!(child.starts_with(prefix));
            assert_eq!(crow(db, zone, &root)?.1, "根目录");
            let (p, title, pos) = crow(db, zone, &child)?;
            assert_eq!(
                (p.as_deref(), title.as_str()),
                (Some(root.as_str()), "子目录")
            );
            assert!(crow(db, zone, &second)?.2 > pos);
            assert_eq!(rename(db, zone, &child, " 已改名 ")?["ok"], true);
            assert_eq!(crow(db, zone, &child)?.1, "已改名");
            assert_eq!(err(rename(db, zone, &child, "  ")), "名称不能为空。");
            assert_eq!(err(rename(db, zone, "missing", "x")), "对象不存在。");
            assert_eq!(err(rename(db, zone, "", "x")), "对象不存在。");
            assert_eq!(
                err(create_call(db, zone, Some("missing"), "x")),
                "上级目录已变化，请刷新重试。"
            );
        }
        assert_eq!(err(create_call(db, "todo", None, "   ")), "名称不能为空。");
        ok_inv(db)
    })
}

#[test]
fn move_folder_all_zones_rejects_cycles_and_defaults() -> TR<()> {
    run(|db| {
        for (zone, default_id) in [
            ("todo", "folder:unfiled"),
            ("review", "review-deck:default"),
            ("system", "system-folder:default"),
        ] {
            let a = create(db, zone, None, "A")?;
            let b = create(db, zone, Some(&a), "B")?;
            let c = create(db, zone, None, "C")?;
            mvf(db, zone, &b, Some(&c))?;
            assert_eq!(crow(db, zone, &b)?.0.as_deref(), Some(c.as_str()));
            mvf(db, zone, &b, None)?;
            assert_eq!(crow(db, zone, &b)?.0, None);
            mvf(db, zone, &b, Some(&a))?;
            assert_eq!(err(mvf(db, zone, &a, Some(&b))), "不能移到自身或下级");
            assert_eq!(err(mvf(db, zone, &a, Some(&a))), "不能移到自身或下级");
            assert_eq!(err(mvf(db, zone, default_id, Some(&a))), "该目录不能移动");
            assert_eq!(err(mvf(db, zone, "missing", Some(&a))), "对象不存在。");
            assert_eq!(
                err(mvf(db, zone, &a, Some("missing"))),
                "请选择有效的目标目录"
            );
        }
        ok_inv(db)
    })
}

#[test]
fn todo_card_moves_update_folder_and_subtree() -> TR<()> {
    run(|db| {
        let f1 = create(db, "todo", None, "待办一")?;
        let f2 = create(db, "todo", None, "待办二")?;
        for id in ["ta", "tb", "tc"] {
            save(db, id, "topic", &f1, json!({}))?;
        }
        mvt(db, "todo", "tc", Some("tb"), "sibling")?;
        assert_eq!(t(db, NP, "tc")?.as_deref(), Some(f1.as_str()));
        mvt(db, "todo", "tb", Some("ta"), "child")?;
        assert_eq!(t(db, NP, "tb")?.as_deref(), Some("ta"));
        mvt(db, "todo", "tc", Some("tb"), "parent")?;
        assert_eq!(t(db, NP, "tc")?.as_deref(), Some("ta"));
        assert_eq!(t(db, NP, "tb")?.as_deref(), Some("tc"));
        mvt(db, "todo", "ta", Some(&f2), "child")?;
        assert_eq!(t(db, NP, "ta")?.as_deref(), Some(f2.as_str()));
        for id in ["ta", "tb", "tc"] {
            assert_eq!(t(db, NF, id)?.as_deref(), Some(f2.as_str()));
        }
        assert_eq!(
            err(mvt(db, "todo", "ta", Some("tc"), "child")),
            "不能移到自身或下级"
        );
        assert_eq!(
            err(mvt(db, "todo", "ta", Some("ta"), "child")),
            "不能移到自身或下级"
        );
        assert_eq!(
            err(mvt(db, "todo", "tc", Some("ta"), "parent")),
            "不能移到自身或下级"
        );
        assert_eq!(
            err(mvt(db, "todo", "ta", Some("missing"), "child")),
            "请选择有效的目标目录或卡片"
        );
        assert_eq!(
            err(mvt(db, "todo", "ta", None, "child")),
            "请选择有效的目标目录或卡片"
        );
        assert_eq!(
            err(mvt(db, "todo", "missing", Some(&f1), "child")),
            "对象不存在。"
        );
        ok_inv(db)
    })
}

#[test]
fn review_card_moves_deck_and_rejects_invalid() -> TR<()> {
    run(|db| {
        let d1 = create(db, "review", None, "牌组一")?;
        let d2 = create(db, "review", None, "牌组二")?;
        save(db, "r1", "cloze", "folder:unfiled", json!({"deckId": d1}))?;
        let before = n(db, NR, "r1")?;
        mvt(db, "review", "r1", Some(&d2), "child")?;
        assert_eq!(t(db, RD, "r1")?.as_deref(), Some(d2.as_str()));
        assert_eq!(n(db, RR, "r1")?, 1);
        assert_eq!(n(db, NR, "r1")?, before + 1);
        mvt(db, "review", "r1", Some(&d2), "child")?;
        assert_eq!(n(db, RR, "r1")?, 1);
        save(db, "t1", "topic", "folder:unfiled", json!({}))?;
        assert_eq!(
            err(mvt(db, "review", "t1", Some(&d2), "child")),
            "请选择检测卡。"
        );
        save(
            db,
            "r2",
            "cloze",
            "folder:unfiled",
            json!({"deckId": d1, "tags": ["hold"]}),
        )?;
        assert_eq!(
            err(mvt(db, "review", "r2", Some(&d2), "child")),
            "留存卡片无法移动"
        );
        assert_eq!(
            err(mvt(db, "review", "r1", None, "child")),
            "请选择有效的目标牌组。"
        );
        assert_eq!(
            err(mvt(db, "review", "r1", Some("missing"), "child")),
            "请选择有效的目标牌组。"
        );
        assert_eq!(
            err(mvt(db, "review", "missing", Some(&d2), "child")),
            "对象不存在。"
        );
        ok_inv(db)
    })
}

#[test]
fn system_card_moves_mount_nest_and_cascade() -> TR<()> {
    run(|db| {
        let s1 = create(db, "system", None, "体系一")?;
        let s2 = create(db, "system", None, "体系二")?;
        for (id, s) in [("m1", &s1), ("m2", &s1), ("m3", &s2)] {
            save(
                db,
                id,
                "material",
                "folder:unfiled",
                json!({"systemFolderId": s}),
            )?;
        }
        mvt(db, "system", "m2", Some("m1"), "child")?;
        assert_eq!(t(db, SF, "m2")?.as_deref(), Some(s1.as_str()));
        assert_eq!(t(db, SP, "m2")?.as_deref(), Some("m1"));
        assert_eq!(
            err(mvt(db, "system", "m1", Some("m2"), "child")),
            "无法移动到自身或自己的下级。"
        );
        assert_eq!(
            err(mvt(db, "system", "m1", Some("m1"), "child")),
            "无法移动到自身或自己的下级。"
        );
        mvt(db, "system", "m2", Some("m1"), "sibling")?;
        assert_eq!(t(db, SP, "m2")?, None);
        assert_eq!(t(db, SF, "m2")?.as_deref(), Some(s1.as_str()));
        mvt(db, "system", "m2", Some("m1"), "child")?;
        mvt(db, "system", "m3", Some("m1"), "parent")?;
        assert_eq!(t(db, SF, "m3")?.as_deref(), Some(s1.as_str()));
        assert_eq!(t(db, SP, "m3")?, None);
        assert_eq!(t(db, SP, "m1")?.as_deref(), Some("m3"));
        assert_eq!(
            err(mvt(db, "system", "m1", Some("m3"), "parent")),
            "无法将下级设为上级。"
        );
        mvt(db, "system", "m3", Some(&s2), "child")?;
        for id in ["m3", "m1", "m2"] {
            assert_eq!(t(db, SF, id)?.as_deref(), Some(s2.as_str()));
        }
        save(db, "t1", "topic", "folder:unfiled", json!({}))?;
        assert_eq!(
            err(mvt(db, "system", "t1", Some(&s1), "child")),
            "仅提取卡可加入体系区。"
        );
        save(
            db,
            "mh",
            "material",
            "folder:unfiled",
            json!({"systemFolderId": s1, "tags": ["hold"]}),
        )?;
        assert_eq!(
            err(mvt(db, "system", "mh", Some(&s2), "child")),
            "留存卡片无法移动"
        );
        assert_eq!(
            err(mvt(db, "system", "m1", Some("missing"), "child")),
            "请选择有效的目标体系或卡片"
        );
        assert_eq!(
            err(mvt(db, "system", "m1", None, "child")),
            "请选择有效的目标体系或卡片"
        );
        ok_inv(db)
    })
}
