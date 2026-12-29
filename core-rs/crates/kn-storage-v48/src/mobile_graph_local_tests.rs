use super::graph;
use crate::connection::LibraryConn;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
type TestResult = Result<(), Box<dyn std::error::Error>>;
const DEF: &str = "system-folder:default";
const NODE_INS: &str = "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id,priority) VALUES(?1,'folder:unfiled','material',?1,0,'2024-01-01T00:00:00.000Z','2024-01-01T00:00:00.000Z','folder:unfiled',5)";
const SC_INS: &str = "INSERT INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) VALUES(?1,?2,?3,0,1)";
const REL_INS: &str = "INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?1,?2,'related')";
fn run(f: impl FnOnce(&mut Connection) -> TestResult) -> TestResult {
    let dir = std::env::temp_dir().join(format!("kn-mobile-graph-local-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}
fn node(db: &Connection, id: &str, folder: &str, parent: Option<&str>) -> TestResult {
    db.execute(NODE_INS, params![id])?;
    db.execute(SC_INS, params![id, folder, parent])?;
    Ok(())
}
fn rel(db: &Connection, parent: &str, child: &str) -> TestResult {
    db.execute(REL_INS, params![parent, child])?;
    Ok(())
}
fn ids(out: &Value) -> Vec<&str> {
    let mut v: Vec<&str> = out["nodes"]
        .as_array()
        .map(|xs| xs.iter().filter_map(|n| n["id"].as_str()).collect())
        .unwrap_or_default();
    v.sort_unstable();
    v
}
fn degree(out: &Value, id: &str) -> u64 {
    let n = out["nodes"]
        .as_array()
        .and_then(|xs| xs.iter().find(|n| n["id"] == id));
    n.and_then(|n| n["degree"].as_u64()).unwrap_or(u64::MAX)
}
#[test]
fn local_large_neighbor_batch_over_512() -> TestResult {
    run(|db| {
        node(db, "center", DEF, None)?;
        db.execute_batch("BEGIN")?;
        for i in 0..520 {
            let id = format!("n{i:03}");
            node(db, &id, DEF, None)?;
            rel(db, "center", &id)?;
        }
        db.execute_batch("COMMIT")?;
        for depth in [1, 2] {
            let a = json!({"scope":"local","centerId":"center","depth":depth,"limit":600});
            let out = graph(db, &a)?;
            assert_eq!(out["nodes"].as_array().map(Vec::len), Some(521));
            assert_eq!(out["edges"].as_array().map(Vec::len), Some(520));
            assert_eq!(out["truncated"], 0);
            assert_eq!(degree(&out, "center"), 520);
        }
        Ok(())
    })
}
#[test]
fn local_filters_unrelated_and_cross_folder_intermediate() -> TestResult {
    run(|db| {
        node(db, "a", DEF, None)?;
        node(db, "b", DEF, Some("a"))?;
        node(db, "c", DEF, None)?;
        rel(db, "b", "c")?;
        node(db, "x", DEF, None)?;
        node(db, "y", DEF, None)?;
        rel(db, "x", "y")?;
        let a = json!({"scope":"local","centerId":"a","depth":2});
        let out = graph(db, &a)?;
        assert_eq!(ids(&out), vec!["a", "b", "c"]);
        assert_eq!(out["edges"].as_array().map(Vec::len), Some(2));
        node(db, "mid", "other", None)?;
        node(db, "m1", "root", Some("mid"))?;
        node(db, "m2", "root", Some("mid"))?;
        node(db, "m3", "root", None)?;
        rel(db, "m1", "m3")?;
        let a = json!({"scope":"local","centerId":"m1","depth":2});
        assert_eq!(ids(&graph(db, &a)?), vec!["m1", "m2", "m3", "mid"]);
        let a = json!({"scope":"local","centerId":"m1","depth":2,"folderId":"root"});
        let out = graph(db, &a)?;
        assert_eq!(ids(&out), vec!["m1", "m2", "m3"]);
        assert_eq!(out["edges"].as_array().map(Vec::len), Some(1));
        let a = json!({"scope":"local","centerId":"m1","depth":2,"folderId":"__all__"});
        assert_eq!(ids(&graph(db, &a)?), vec!["m1", "m2", "m3", "mid"]);
        Ok(())
    })
}
#[test]
fn local_limit_truncated_max_edges_degree_and_parallel_paths() -> TestResult {
    run(|db| {
        for id in ["c", "h", "a", "b", "d"] {
            node(db, id, DEF, None)?;
        }
        for (p, c) in [("c", "h"), ("c", "a"), ("h", "a"), ("h", "b"), ("h", "d")] {
            rel(db, p, c)?;
        }
        let a = json!({"scope":"local","centerId":"c","limit":2});
        let out = graph(db, &a)?;
        assert_eq!(ids(&out), vec!["c", "h"]);
        assert_eq!(out["truncated"], 3);
        assert_eq!(out["edges"].as_array().map(Vec::len), Some(1));
        assert_eq!(degree(&out, "c"), 1);
        assert_eq!(degree(&out, "h"), 1);
        let a = json!({"scope":"local","centerId":"c","limit":10,"maxEdges":2});
        let out = graph(db, &a)?;
        let es = out["edges"].as_array().ok_or("edges")?;
        assert_eq!(es.len(), 2);
        assert_eq!(degree(&out, "c"), 2);
        assert_eq!(degree(&out, "a"), 1);
        assert_eq!(degree(&out, "h"), 1);
        assert_eq!(degree(&out, "b"), 0);
        assert_eq!(degree(&out, "d"), 0);
        node(db, "p", DEF, None)?;
        node(db, "q", DEF, Some("p"))?;
        node(db, "r", DEF, None)?;
        node(db, "s", DEF, Some("q"))?;
        rel(db, "p", "q")?;
        rel(db, "p", "r")?;
        rel(db, "r", "s")?;
        let a = json!({"scope":"local","centerId":"p","depth":2});
        let out = graph(db, &a)?;
        assert_eq!(ids(&out), vec!["p", "q", "r", "s"]);
        let es = out["edges"].as_array().ok_or("edges")?;
        assert_eq!(es.len(), 5);
        let nested = es.iter().filter(|e| e["kind"] == "nested").count();
        let related = es.iter().filter(|e| e["kind"] == "related").count();
        assert_eq!((nested, related), (2, 3));
        let mut seen = std::collections::HashSet::new();
        for e in es {
            let key = (
                e["source"].as_str(),
                e["target"].as_str(),
                e["kind"].as_str(),
            );
            assert!(seen.insert(key));
        }
        assert_eq!(degree(&out, "s"), 2);
        assert_eq!(degree(&out, "q"), 3);
        assert_eq!(degree(&out, "p"), 3);
        Ok(())
    })
}

#[test]
fn sibling_relation_is_included_as_related_edge() -> TestResult {
    run(|db| {
        node(db, "a", DEF, None)?;
        node(db, "b", DEF, None)?;
        db.execute(
            "INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?1,?2,'sibling')",
            params!["a", "b"],
        )?;
        let out = graph(db, &json!({"scope":"local","centerId":"a"}))?;
        assert_eq!(ids(&out), vec!["a", "b"]);
        let all = graph(db, &json!({"scope":"global"}))?;
        assert_eq!(all["edges"].as_array().map(Vec::len), Some(1));
        let es = out["edges"].as_array().ok_or("edges")?;
        assert!(es.iter().all(|e| e["kind"] == "related"));
        Ok(())
    })
}
