//! 在安卓上接收已关闭的 PC v48 三库副本。拒绝缺件、旧缓存或错配，不初始化空库。
use crate::connection::{assert_history_pair, map_sql_err, read_user_version, LibraryConn};
use kn_kernel::{KnError, KnResult, LIBRARY_SCHEMA_VERSION};
use rusqlite::{Connection, OpenFlags};
use std::path::Path;

fn invalid(reason: &str) -> KnError {
    KnError::IntegrityViolation(format!("无法接收 PC 资料库：{reason}"))
}

// 独立接收目录中，PC 整库备份只携带主库和历史库。搜索索引可从节点重建。
pub(super) fn open(dir: &Path) -> KnResult<LibraryConn> {
    let indexed = dir.join("fts.sqlite").is_file();
    for name in ["library.sqlite", "history.sqlite"] {
        let file = dir.join(name);
        if !file.is_file() || file.metadata().map_or(true, |m| m.len() == 0) {
            return Err(invalid(&format!("缺少有效的 {name}")));
        }
    }
    {
        let c = Connection::open_with_flags(
            dir.join("library.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(map_sql_err)?;
        if read_user_version(&c)? != LIBRARY_SCHEMA_VERSION {
            return Err(invalid("主库版本不匹配"));
        }
        for (sql, name) in [
            ("ATTACH DATABASE ?1 AS hist", "history.sqlite"),
            ("ATTACH DATABASE ?1 AS fts", "fts.sqlite"),
        ] {
            if name == "fts.sqlite" && !indexed {
                continue;
            }
            c.execute(sql, [dir.join(name).to_string_lossy().as_ref()])
                .map_err(map_sql_err)?;
        }
        c.execute_batch("PRAGMA query_only=ON; BEGIN")
            .map_err(map_sql_err)?;
        if !assert_history_pair(&c)? {
            return Err(invalid("缺少主库与历史库配对标记"));
        }
        let preview:bool=c.query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key LIKE 'kn.android.snapshotPreview.%')",
            [],|r|r.get(0),
        ).map_err(map_sql_err)?;
        if preview {
            return Err(invalid("不能将旧快照预演目录用作主库"));
        }
        for sql in [
            "PRAGMA main.quick_check",
            "PRAGMA hist.quick_check",
            "PRAGMA fts.quick_check",
        ] {
            if sql == "PRAGMA fts.quick_check" && !indexed {
                continue;
            }
            if c.query_row(sql, [], |r| r.get::<_, String>(0))
                .map_err(map_sql_err)?
                != "ok"
            {
                return Err(invalid("SQLite 完整性校验失败"));
            }
        }
        if indexed {
            c.prepare("SELECT id,title,content,answer FROM fts.nodes_substrings LIMIT 0")
                .map_err(map_sql_err)?;
        }
        let report = crate::invariants::assert_all_db_invariants(&c)?;
        if !report.ok {
            return Err(invalid(&format!(
                "{} 项数据约束未通过",
                report.violations.len()
            )));
        }
    }
    let lib = LibraryConn::open(dir, false)?;
    while crate::fts::flush_fts_dirty(&lib.conn, Some(512))? != 0 {}
    Ok(lib)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn pc_transfer_rejects_partial_mismatched_and_preview() -> Result<(), Box<dyn std::error::Error>>
    {
        let root = std::env::temp_dir().join(format!("kn-transfer-{}", uuid::Uuid::new_v4()));
        let pc = root.join("pc");
        let test = root.join("test");
        assert!(open(&test).is_err());
        assert!(!test.exists());
        let src = LibraryConn::open(&pc, true)?;
        crate::legacy_import::migrate_legacy_snapshot_json(
            &src.conn,
            r#"{"cards":[{"id":"a","title":"同名"},{"id":"b","title":"同名","kind":"cloze"}],"logs":[{"eventId":"e","nodeId":"b","rating":3,"reviewedAt":42}]}"#,
        )?;
        drop(src);
        drop(LibraryConn::open(&test, true)?);
        fs::copy(pc.join("library.sqlite"), test.join("library.sqlite"))?;
        let before = fs::read(test.join("library.sqlite"))?;
        assert!(open(&test).is_err());
        assert_eq!(before, fs::read(test.join("library.sqlite"))?);
        fs::remove_file(test.join("fts.sqlite"))?;
        fs::remove_file(test.join("history.sqlite"))?;
        assert!(open(&test).is_err());
        assert!(!test.join("fts.sqlite").exists());
        fs::copy(pc.join("history.sqlite"), test.join("history.sqlite"))?;
        let rebuilt = open(&test)?;
        let count: i64 = rebuilt.conn.query_row(
            "SELECT count(*) FROM fts.nodes_substrings WHERE title='同名'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(count, 2);
        drop(rebuilt);
        fs::copy(pc.join("fts.sqlite"), test.join("fts.sqlite"))?;
        let lib = open(&test)?;
        let n: i64 =
            lib.conn
                .query_row("SELECT count(*) FROM nodes WHERE title='同名'", [], |r| {
                    r.get(0)
                })?;
        assert_eq!(n, 2);
        lib.conn
            .execute("UPDATE nodes SET title='移动端' WHERE id='b'", [])?;
        crate::fts::fts_index_sync(&lib.conn, "b", false)?;
        drop(lib);
        let lib = open(&test)?;
        let title:String=lib.conn.query_row("SELECT n.title FROM nodes n JOIN hist.review_log l ON l.node_id=n.id JOIN fts.nodes_substrings f ON f.id=n.id AND f.title=n.title WHERE l.event_id='e'",[],|r|r.get(0))?;
        assert_eq!(title, "移动端");
        lib.conn.execute(
            "INSERT INTO settings VALUES('kn.android.snapshotPreview.v2','1')",
            [],
        )?;
        drop(lib);
        assert!(open(&test).is_err());
        fs::remove_dir_all(root)?;
        Ok(())
    }
}
