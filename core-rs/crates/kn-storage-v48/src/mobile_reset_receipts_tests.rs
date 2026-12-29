//! 使用隔离资料库和独立拼出的桌面 JSON 字节验证归零交换协议。
use super::*;
use sha2::{Digest, Sha256};

fn sha(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}
fn active(db: &Connection) -> Result<Value, Box<dyn std::error::Error>> {
    let raw:String=db.query_row("SELECT s.value FROM hist.study_operations o JOIN settings s ON s.key='clearMarker:'||o.event_id WHERE o.node_id='c' AND o.session_id='study-clear-v1' AND o.undone_at IS NULL",[],|r|r.get(0))?;
    Ok(serde_json::from_str(&raw)?)
}
fn core_json(event: &str, previous: &str, digest: &str, count: usize) -> String {
    format!(
        r#"{{"cardId":"c","clearId":"{event}","previous":{previous},"at":{NOW},"digest":"{digest}","reviewCount":{count},"resetPriority":7}}"#
    )
}
#[test]
fn desktop_digest_and_second_clear_continuity() -> Test {
    run(|db| {
        seed_settings(db)?;
        save(db, "c", "cloze")?;
        db.execute_batch("UPDATE nodes SET priority=8 WHERE id='c';
        UPDATE review_cards SET enabled=1 WHERE node_id='c';
        UPDATE reading_state SET enabled=0 WHERE node_id='c';
        INSERT INTO hist.reading_log VALUES('r','c',90,'read','{}','{}',NULL);
        INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
        VALUES('z','c',100,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}'),('a','c',110,4,'ts-fsrs/6.0.0:FSRS-6','{}','{}');")?;
        let deck: String = db.query_row(
            "SELECT review_deck_id FROM review_cards WHERE node_id='c'",
            [],
            |r| r.get(0),
        )?;
        reset(db, "c", "clearAlgorithm", json!({}))?;
        let first = active(db)?;
        let event = first["clearId"].as_str().ok_or("缺少清除编号")?;
        let base = |at| {
            format!(
                r#"["c","{event}",null,{at},2,{{"kind":"cloze","priority":8,"review":1,"push":0,"deck":"{deck}","held":0}},[{{"kind":"reading","event_id":"r","reviewed_at":90,"action":"read","undone_at":null}}]]"#
            )
        };
        let ratings = r#"["a",110,4,null]["z",100,3,null]"#;
        let digest = sha(&format!(r#"{}["priority",7]{ratings}"#, base(NOW)));
        let origin = sha(&format!("{}{ratings}", base(0)));
        let core = core_json(event, "null", &digest, 2);
        assert_eq!(first, serde_json::from_str::<Value>(&core)?);
        let key = format!("clearOriginHash:{event}");
        assert_eq!(setting(db, &key), Some(json!(origin).to_string()));
        reset(db, "c", "clearAlgorithm", json!({}))?;
        let second = active(db)?;
        assert_eq!(second["previous"], event);
        let receipt = sha(&core);
        assert_eq!(setting(db, &key), None);
        assert_eq!(
            setting(db, &format!("clearMarker:{event}")),
            Some(json!(receipt).to_string())
        );
        let next = core_json(
            second["clearId"].as_str().ok_or("缺少新编号")?,
            &json!(event).to_string(),
            second["digest"].as_str().ok_or("缺少摘要")?,
            0,
        );
        assert_eq!(second["continuity"]["receipt"], receipt);
        assert_eq!(
            second["continuity"]["proof"],
            sha(&format!(r#"[{next},"{receipt}","{origin}"]"#))
        );
        Ok(())
    })
}

#[test]
fn retire_only_matching_study_events_and_content() -> Test {
    run(|db| {
        save(db, "c", "cloze")?;
        save(db, "m", "material")?;
        db.execute_batch(r#"INSERT INTO settings VALUES
        ('syncPendingOp:f','{"nodeId":"c","id":"f","kind":"fsrs"}'),
        ('syncPendingOp:r','{"nodeId":"c","id":"r","kind":"reading"}'),
        ('syncPendingOp:x','{"nodeId":"c","id":"x","kind":"relation"}'),
        ('syncPendingOp:m','{"nodeId":"m","id":"m","kind":"fsrs"}'),
        ('syncConflictRecord:s','{"detail":{"nodeId":"c","incoming":{"nodeId":"c","kind":"schedule","id":"s"}}}');
        INSERT INTO sync_content_versions(version_id,node_id,parents,value) VALUES
        ('v1','c','[]','{"todoStart":{"due":1},"body":"ok"}'),('v2','m','[]','{"todoStart":1}');
        CREATE TEMP TABLE kind_todo_undo(node_id TEXT);
        INSERT INTO kind_todo_undo VALUES('c'),('m');"#)?;
        reset(db, "c", "clearAlgorithm", json!({}))?;
        for (event, kind, key) in [
            ("f", "review", "syncPendingOp:f"),
            ("r", "reading", "syncPendingOp:r"),
            ("s", "study", "syncConflictRecord:s"),
        ] {
            assert_eq!(setting(db, key), None);
            let actual: String = db.query_row(
                "SELECT kind FROM sync_op_stream WHERE event_id=?1",
                [event],
                |r| r.get(0),
            )?;
            assert_eq!(actual, kind);
        }
        for key in ["syncPendingOp:m", "syncPendingOp:x"] {
            assert!(setting(db, key).is_some());
        }
        for (version, expected) in [("v1", json!({"body":"ok"})), ("v2", json!({"todoStart":1}))] {
            let raw: String = db.query_row(
                "SELECT value FROM sync_content_versions WHERE version_id=?1",
                [version],
                |r| r.get(0),
            )?;
            assert_eq!(serde_json::from_str::<Value>(&raw)?, expected);
        }
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM temp.kind_todo_undo WHERE node_id=?",
                "c"
            )?,
            0
        );
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM temp.kind_todo_undo WHERE node_id=?",
                "m"
            )?,
            1
        );
        Ok(())
    })
}

#[test]
fn ignored_marker_or_watermark_rolls_back_retirement() -> Test {
    for target in [
        "settings WHEN NEW.key GLOB 'clearMarker:*'",
        "hist.study_operations WHEN NEW.session_id='study-clear-v1'",
    ] {
        run(|db| {
            save(db, "c", "cloze")?;
            db.execute_batch(r#"INSERT INTO settings VALUES('syncPendingOp:f','{"nodeId":"c","id":"f","kind":"fsrs"}');
            INSERT INTO hist.reading_log VALUES('r','c',90,'read','{}','{}',NULL);"#)?;
            db.execute_batch(&format!("CREATE TEMP TRIGGER ignore_clear BEFORE INSERT ON {target} BEGIN SELECT RAISE(IGNORE); END;"))?;
            assert!(reset(db, "c", "clearAlgorithm", json!({})).is_err());
            assert!(setting(db, "syncPendingOp:f").is_some());
            assert_eq!(
                count(
                    db,
                    "SELECT count(*) FROM hist.reading_log WHERE node_id=?",
                    "c"
                )?,
                1
            );
            assert_eq!(
                count(
                    db,
                    "SELECT count(*) FROM sync_op_stream WHERE event_id=?",
                    "f"
                )?,
                0
            );
            assert_eq!(count(db,"SELECT count(*) FROM hist.study_operations WHERE node_id=? AND session_id='study-clear-v1'","c")?,0);
            Ok(())
        })?;
    }
    Ok(())
}
