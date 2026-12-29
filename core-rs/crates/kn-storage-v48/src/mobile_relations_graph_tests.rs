//! 关联图谱树分支与批量查询单测（由 `mobile_relations_tests` 拆分子模块）。
use super::*;

#[test]
fn memory_branch_is_direct_tree_not_related_and_related_queries_are_batched() -> TestResult {
    run(|db| {
        for id in ["a", "b", "c", "d"] {
            save(db, id, "material", "")?;
        }
        // 直属树：b 的父卡为 a，c 与 b 同级；d 与 a 手动关联。
        db.execute("UPDATE nodes SET parent_id='a' WHERE id='b'", [])?;
        db.execute("UPDATE nodes SET parent_id='a' WHERE id='c'", [])?;
        related(db, "b", "d", json!("parent"))?;
        related(db, "b", "c", json!("sibling"))?;

        crate::mobile_relations::related_query_count_start();
        let mem = tree(db, "b", "memory")?;
        assert_eq!(crate::mobile_relations::related_query_count_take(), 0);
        check(
            &mem,
            &[("a", "parent", 0), ("b", "current", 1), ("c", "sibling", 1)],
        );
        assert!(mem["tree"]["rows"]
            .as_array()
            .is_some_and(|r| r.iter().all(|x| x.get("arrow").is_none())));
        let todo = tree(db, "b", "todo")?;
        assert_eq!(mem, todo);

        crate::mobile_relations::related_query_count_start();
        let rel = tree(db, "b", "related")?;
        assert_eq!(crate::mobile_relations::related_query_count_take(), 1);
        assert_eq!(len(&rel), 3);
        assert_eq!(rel["tree"]["rows"][0]["role"], "current");
        assert!(rel["tree"]["rows"][1]["arrow"] == true);
        Ok(())
    })
}

#[test]
fn related_edges_filter_hold_deleted_and_dedupe_in_sorted_order() -> TestResult {
    run(|db| {
        for id in ["a", "b", "c", "d", "e"] {
            save(db, id, "material", "")?;
        }
        related(db, "a", "b", json!("parent"))?;
        related(db, "a", "c", json!("sibling"))?;
        related(db, "a", "d", json!("child"))?;
        related(db, "a", "e", json!(null))?;
        db.execute("INSERT INTO node_tags(node_id,tag) VALUES('c','hold')", [])?;
        db.execute(
            "UPDATE nodes SET deleted_at='2024-01-02T00:00:00.000Z' WHERE id='d'",
            [],
        )?;
        crate::mobile_relations::related_query_count_start();
        let rel = tree(db, "a", "related")?;
        assert_eq!(crate::mobile_relations::related_query_count_take(), 1);
        check(
            &rel,
            &[("a", "current", 0), ("b", "parent", 1), ("e", "related", 1)],
        );
        inv(db)
    })
}
