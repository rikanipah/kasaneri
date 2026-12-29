//! 挂载端内容同步日志查询单测：入参拒绝、分页、游标保存与同代单调性。
use super::query::CURSOR_INVALID;
use super::{list, missing, peer_seq, read, save_peer_seq};
use crate::connection::LibraryConn;
use crate::mobile_content_journal::{index_id, set_setting, setting_or_null};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;

fn error_text(result: KnResult<Value>) -> String {
    match result {
        Err(err) => err.to_string(),
        Ok(value) => format!("预期失败却得到 {value}"),
    }
}

fn run(f: impl FnOnce(&mut Connection) -> TR<()>) -> TR<()> {
    let dir = std::env::temp_dir().join(format!("kn-journal-query-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    let res = f(&mut lib.conn);
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    res
}

fn current_index(db: &Connection) -> KnResult<String> {
    index_id(db)
}

fn sequence(db: &Connection) -> KnResult<i64> {
    Ok(setting_or_null(db, "syncContentSequence")?
        .as_i64()
        .unwrap_or(0))
}

fn set_sequence(db: &Connection, seq: i64) -> KnResult<()> {
    set_setting(db, "syncContentSequence", &json!(seq))
}

fn insert_version(db: &Connection, id: &str, seq: i64) -> TR<()> {
    db.execute(
        "INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at,seq) VALUES(?1,'n','[]','{}',0,?2)",
        params![id, seq],
    )?;
    Ok(())
}

fn vid(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

#[test]
fn list_rejects_illegal_since_after_and_limit() -> TR<()> {
    run(|db| {
        let a = vid('a');
        insert_version(db, &a, 1)?;
        let good_since = json!({"since": 0, "limit": 200});
        let _ = list(db, &good_since)?;
        let good_after = json!({"after": null, "limit": 1});
        let _ = list(db, &good_after)?;

        for bad in [
            json!({"since": -1, "limit": 10}),
            json!({"since": "1", "limit": 10}),
            json!({"since": 1.5, "limit": 10}),
            json!({"since": 9007199254740992.0, "limit": 10}),
            json!({"since": null, "limit": 10}),
            json!({"since": 0, "limit": 0}),
            json!({"since": 0, "limit": 201}),
            json!({"since": 0, "limit": 1.5}),
            json!({"since": 0, "limit": "10"}),
            json!({"after": 1, "limit": 10}),
            json!({"after": "非法参数", "limit": 10}),
            json!({"after": "abcd", "limit": 10}),
            json!({"after": "A".repeat(64), "limit": 10}),
            json!({"after": null, "limit": 0}),
            json!({"after": null, "limit": 201}),
            json!({"after": null, "limit": 10.5}),
        ] {
            let err = error_text(list(db, &bad));
            assert!(
                err.contains("卡片版本分页参数无效。"),
                "args={bad}, err={err}"
            );
            assert!(matches!(list(db, &bad), Err(KnError::InvalidInput(_))));
        }
        Ok(())
    })
}

#[test]
fn list_pages_by_since_and_by_version_id_cursor() -> TR<()> {
    run(|db| {
        let a = vid('a');
        let b = vid('b');
        let c = vid('c');
        insert_version(db, &a, 1)?;
        insert_version(db, &b, 2)?;
        insert_version(db, &c, 3)?;

        let page = list(db, &json!({"since": 1, "limit": 1}))?;
        assert_eq!(page["entries"], json!([{"id": b, "seq": 2}]));
        assert_eq!(page["more"], true);
        assert_eq!(page["lastSeq"], 2);
        let tail = list(db, &json!({"since": 2, "limit": 1}))?;
        assert_eq!(tail["entries"], json!([{"id": c, "seq": 3}]));
        assert_eq!(tail["more"], false);

        let first = list(db, &json!({"after": null, "limit": 1}))?;
        assert_eq!(first["ids"], json!([a]));
        assert_eq!(first["nextAfter"], a);
        let second = list(db, &json!({"after": a, "limit": 1}))?;
        assert_eq!(second["ids"], json!([b]));
        assert_eq!(second["nextAfter"], b);
        Ok(())
    })
}

#[test]
fn read_and_missing_reject_invalid_id_batches() -> TR<()> {
    run(|db| {
        let a = vid('a');
        let b = vid('b');
        insert_version(db, &a, 1)?;
        let rows = read(db, &json!({"ids": [a, a, b]}))?;
        assert_eq!(rows.as_array().map(|v| v.len()), Some(1));
        assert_eq!(rows[0]["id"], a);
        assert_eq!(missing(db, &json!({"ids": [a, a, b]}))?, json!([b]));

        for bad in [
            json!({"ids": "not-array"}),
            json!({"ids": ["非法参数"]}),
            json!({"ids": vec![a.clone(); 201]}),
            json!({"ids": [a.clone(), 12]}),
        ] {
            let err = error_text(read(db, &bad));
            assert!(
                err.contains("卡片版本编号批次无效。"),
                "args={bad}, err={err}"
            );
            let err = error_text(missing(db, &bad));
            assert!(
                err.contains("卡片版本编号批次无效。"),
                "args={bad}, err={err}"
            );
        }
        Ok(())
    })
}

#[test]
fn peer_seq_requires_valid_device_and_index() -> TR<()> {
    run(|db| {
        let index = current_index(db)?;
        assert_eq!(
            peer_seq(db, &json!({"deviceId": "dev-1", "indexId": &index}))?,
            0
        );
        for bad in [
            json!({"deviceId": "", "indexId": "idx"}),
            json!({"deviceId": "dev-1", "indexId": ""}),
            json!({"deviceId": 7, "indexId": "idx"}),
            json!({"deviceId": "dev-1", "indexId": 7}),
            json!({"deviceId": "dev-1", "indexId": "x".repeat(201)}),
            json!({"indexId": "idx"}),
        ] {
            let err = error_text(peer_seq(db, &bad));
            assert!(err.contains(CURSOR_INVALID), "args={bad}, err={err}");
        }
        Ok(())
    })
}

#[test]
fn save_peer_seq_rejects_invalid_args_and_illegal_cursor_writes() -> TR<()> {
    run(|db| {
        let index = current_index(db)?;
        let a = vid('a');
        let b = vid('b');
        let c = vid('c');
        insert_version(db, &a, 1)?;
        insert_version(db, &b, 2)?;
        set_sequence(db, 2)?;

        for bad in [
            json!({"deviceId": "", "indexId": index, "seq": 1}),
            json!({"deviceId": "dev-1", "indexId": "", "seq": 1}),
            json!({"deviceId": "dev-1", "indexId": index, "seq": -1}),
            json!({"deviceId": "dev-1", "indexId": index, "seq": 1.5}),
            json!({"deviceId": "dev-1", "indexId": index, "seq": "1"}),
            json!({"deviceId": "dev-1", "indexId": index, "seq": null}),
            json!({"deviceId": "dev-1", "indexId": index}),
        ] {
            let err = error_text(save_peer_seq(db, &bad));
            assert!(err.contains(CURSOR_INVALID), "args={bad}, err={err}");
            let count: i64 =
                db.query_row("SELECT count(*) FROM sync_content_peer_seq", [], |r| {
                    r.get(0)
                })?;
            assert_eq!(count, 0);
        }

        // 同代推进与重复保存均允许。
        assert_eq!(
            save_peer_seq(
                db,
                &json!({"deviceId": "dev-1", "indexId": index, "seq": 1})
            )?,
            json!({"ok": true})
        );
        assert_eq!(
            save_peer_seq(
                db,
                &json!({"deviceId": "dev-1", "indexId": index, "seq": 2})
            )?,
            json!({"ok": true})
        );
        assert_eq!(
            save_peer_seq(
                db,
                &json!({"deviceId": "dev-1", "indexId": index, "seq": 2})
            )?,
            json!({"ok": true})
        );
        assert_eq!(
            peer_seq(db, &json!({"deviceId": "dev-1", "indexId": index}))?,
            2
        );

        // 同代序号倒退必须拒绝且不改写已存游标。
        let back = error_text(save_peer_seq(
            db,
            &json!({"deviceId": "dev-1", "indexId": index, "seq": 1}),
        ));
        assert!(back.contains(CURSOR_INVALID), "{back}");
        assert_eq!(
            peer_seq(db, &json!({"deviceId": "dev-1", "indexId": index}))?,
            2
        );

        // 索引代次更替：旧代次游标保存拒绝，新代次从 0 起保存并禁止倒退。
        insert_version(db, &c, 3)?;
        set_sequence(db, 3)?;
        set_setting(db, "syncContentIndexId", &json!("new-index"))?;
        // 合法换代从 0 起保存（旧代次游标不延续到新代次）。
        let stale = error_text(save_peer_seq(
            db,
            &json!({"deviceId": "dev-1", "indexId": index, "seq": 1}),
        ));
        assert!(stale.contains(CURSOR_INVALID), "{stale}");
        assert_eq!(
            peer_seq(db, &json!({"deviceId": "dev-1", "indexId": "new-index"}))?,
            0
        );
        assert_eq!(
            save_peer_seq(
                db,
                &json!({"deviceId": "dev-1", "indexId": "new-index", "seq": 0})
            )?,
            json!({"ok": true})
        );
        assert_eq!(
            peer_seq(db, &json!({"deviceId": "dev-1", "indexId": "new-index"}))?,
            0
        );
        assert_eq!(
            save_peer_seq(
                db,
                &json!({"deviceId": "dev-1", "indexId": "new-index", "seq": 0})
            )?,
            json!({"ok": true})
        );
        assert_eq!(
            save_peer_seq(
                db,
                &json!({"deviceId": "dev-1", "indexId": "new-index", "seq": 3})
            )?,
            json!({"ok": true})
        );
        let back = error_text(save_peer_seq(
            db,
            &json!({"deviceId": "dev-1", "indexId": "new-index", "seq": 2}),
        ));
        assert!(back.contains(CURSOR_INVALID), "{back}");
        assert_eq!(
            peer_seq(db, &json!({"deviceId": "dev-1", "indexId": "new-index"}))?,
            3
        );
        assert_eq!(sequence(db)?, 3);
        Ok(())
    })
}
