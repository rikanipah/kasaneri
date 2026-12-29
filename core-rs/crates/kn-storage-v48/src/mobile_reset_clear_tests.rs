//! 单卡归零和失败回滚。
use super::*;
#[test]
fn clear_algorithm_erases_history_resets_priority_and_drops_undo() -> Test {
    run(|db| {
        seed_settings(db)?;
        save(db, "c", "cloze")?;
        save(db, "m", "material")?;
        db.execute_batch(
            "UPDATE nodes SET priority=5 WHERE id='m';
             UPDATE nodes SET priority=9 WHERE id='c';
             UPDATE review_cards SET enabled=0,stage=2,reps=5,lapses=3,due_at=600 WHERE node_id='c';
             UPDATE reading_state SET enabled=0,due_at=500,interval_ms=1000,reps=3,last_read_at=400 WHERE node_id='c';
             INSERT OR REPLACE INTO settings VALUES('todoOrigin:c','{\"read\":9,\"later\":9,\"sort\":9,\"paused\":true}');
             INSERT INTO settings VALUES('todoAdjustment:c','{\"x\":1}');
             INSERT INTO settings VALUES('readingPendingGrade:c','{\"a\":2}');
             INSERT OR REPLACE INTO settings VALUES('todoStart:c','{\"due\":1}');",
        )?;
        let first = reset(db, "c", "resetReview", json!({}))?;
        let token = first["undoToken"]
            .as_str()
            .ok_or("缺少 undoToken")?
            .to_owned();
        db.execute_batch(
            "UPDATE review_cards SET enabled=0,stage=2,reps=5,lapses=3,due_at=600,state='{\"state\":2,\"reps\":5}' WHERE node_id='c';
             UPDATE reading_state SET enabled=0,due_at=500,interval_ms=1000,reps=3,last_read_at=400,buried_until=999 WHERE node_id='c';
             UPDATE review_cards SET buried_until=999 WHERE node_id='c';
             INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES('c','leech'),('c','later'),('c','buried');
             INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
               VALUES('rv1','c',100,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}');
             INSERT INTO hist.reading_log VALUES('r1','c',100,'read','{}','{}',NULL);
             INSERT INTO hist.anki_review_log VALUES('src','rid','cid','c',100,'{}');
             INSERT INTO hist.study_operations VALUES('old','sync-schedule-v1','c','schedule',100,'{}','{}',NULL);
             INSERT INTO sync_op_stream(kind,event_id) VALUES('review','rv1'),('reading','r1'),('study','old');",
        )?;
        let res = reset(db, "c", "clearAlgorithm", json!({}))?;
        assert!(res.get("undoToken").is_none(), "归零不可撤销");
        let card = &res["card"];
        assert_eq!(card["priority"], 7);
        assert_eq!(card["stage"], 0);
        assert_eq!(card["reviewState"]["reps"], 0);
        assert_eq!(card["reviewState"]["state"], 0);
        assert_eq!(card["reviewDueAt"], NOW);
        assert_eq!(card["reviewEnabled"], 0);
        assert_eq!(card["readingEnabled"], 1);
        assert_eq!(card["readingDueAt"], due(NOW)?);
        assert_eq!(card["readingReps"], 0);
        assert_eq!(card["readingIntervalMs"], 0);
        assert!(card["readingLastAt"].is_null());
        assert_eq!(card["readingOrigin"]["paused"], false);
        assert_eq!(card["content"], "问题");
        assert_eq!(card["answer"], "答案");
        assert_eq!(tags(card), vec!["手动".to_owned()]);
        for sql in [
            "SELECT count(*) FROM hist.review_log WHERE node_id=?",
            "SELECT count(*) FROM hist.reading_log WHERE node_id=?",
            "SELECT count(*) FROM hist.anki_review_log WHERE node_id=?",
            "SELECT count(*) FROM hist.review_log_node_rollup WHERE node_id=?",
        ] {
            assert_eq!(count(db, sql, "c")?, 0, "{sql}");
        }
        assert_eq!(setting(db, "todoAdjustment:c"), None);
        assert_eq!(setting(db, "readingPendingGrade:c"), None);
        assert_eq!(setting(db, "todoStart:c"), None);
        let clears: Vec<(String, String, String)> = {
            let mut stmt = db.prepare(
                "SELECT event_id,session_id,before_state FROM hist.study_operations WHERE node_id='c'")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<Result<_, _>>()?
        };
        assert_eq!(clears.len(), 1);
        assert!(clears[0].0.starts_with("clear:"));
        assert_eq!(clears[0].1, "study-clear-v1");
        assert_eq!(clears[0].2, "{}");
        let after: String = db.query_row(
            "SELECT after_state FROM hist.study_operations WHERE node_id='c'",
            [],
            |r| r.get(0),
        )?;
        let after: Value = serde_json::from_str(&after)?;
        assert!(after.get("schedule").is_none());
        assert_eq!(after["details"]["action"], "clear");
        assert_eq!(after["details"]["operation"], "clear-algorithm");
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM sync_op_stream WHERE event_id=?",
                "rv1"
            )?,
            1
        );
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM sync_op_stream WHERE event_id=?",
                "r1"
            )?,
            1
        );
        assert_eq!(
            count(db, "SELECT count(*) FROM sync_op_stream WHERE event_id=(SELECT event_id FROM hist.study_operations WHERE node_id=?)", "c")?,
            0);
        assert!(
            undo(db, "c", &token, NOW + 100).is_err(),
            "归零后旧撤销凭据失效"
        );
        let history = call(db, "mobileCardHistory", json!({"id":"c"}))?;
        assert_eq!(history["rows"].as_array().map(Vec::len), Some(1));
        assert_eq!(history["rows"][0]["label"], "归零卡片所有算法历史");
        // 再次归零只保留最新一条清除记录
        let again = reset(db, "c", "clearAlgorithm", json!({"now":NOW + 1000}))?;
        assert!(again.get("undoToken").is_none());
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.study_operations WHERE node_id=?",
                "c"
            )?,
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM hist.study_operations WHERE node_id='c' AND reviewed_at=?1",
                [NOW + 1000],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        // 留存卡片拒绝归零
        db.execute("INSERT INTO node_tags(node_id,tag) VALUES('m','hold')", [])?;
        assert!(reset(db, "m", "clearAlgorithm", json!({})).is_err());
        assert_eq!(
            db.query_row("SELECT priority FROM nodes WHERE id='m'", [], |r| r
                .get::<_, i64>(0))?,
            5
        );
        Ok(())
    })
}

#[test]
fn failed_transactions_roll_back_state_history_and_undo_tokens() -> Test {
    run(|db| {
        seed_settings(db)?;
        save(db, "m", "material")?;
        save(db, "c", "cloze")?;
        db.execute_batch(
            "UPDATE nodes SET priority=9 WHERE id='m';
             UPDATE reading_state SET enabled=0,due_at=111,interval_ms=5000,reps=4,last_read_at=222 WHERE node_id='m';
             INSERT INTO settings VALUES('todoOrigin:m','{\"read\":9,\"later\":9,\"sort\":9,\"paused\":true}');
             INSERT INTO settings VALUES('todoAdjustment:m','{\"x\":1}');
             INSERT INTO settings VALUES('readingPendingGrade:m','{\"a\":2}');
             INSERT INTO hist.reading_log VALUES('r1','m',100,'read','{}','{}',NULL);
             INSERT INTO sync_op_stream(kind,event_id) VALUES('reading','r1');",
        )?;
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_origin BEFORE INSERT ON settings WHEN NEW.key='todoOrigin:m' \
             BEGIN SELECT RAISE(ABORT,'boom'); END;",
        )?;
        assert!(reset(db, "m", "resetTodo", json!({})).is_err());
        db.execute_batch("DROP TRIGGER fail_origin")?;
        let state: (i64, i64, i64, i64) = db.query_row(
            "SELECT enabled,due_at,interval_ms,reps FROM reading_state WHERE node_id='m'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        assert_eq!(state, (0, 111, 5000, 4));
        assert_eq!(
            setting(db, "todoAdjustment:m").as_deref(),
            Some("{\"x\":1}")
        );
        assert_eq!(
            setting(db, "readingPendingGrade:m").as_deref(),
            Some("{\"a\":2}")
        );
        assert_eq!(setting(db, "mobileResetUndo"), None);
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.study_operations WHERE node_id=?",
                "m"
            )?,
            0
        );
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.reading_log WHERE node_id=?",
                "m"
            )?,
            1
        );

        // 归零中途失败：历史、优先度、标签与已有撤销凭据全部保持原样
        db.execute(
            "UPDATE review_cards SET enabled=0,stage=2,reps=4,state=?1,due_at=600 WHERE node_id='c'",
            [LEARNED],
        )?;
        db.execute_batch(
            "UPDATE nodes SET priority=9 WHERE id='c';
             INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES('c','leech'),('c','later');
             INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
               VALUES('rv1','c',100,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}');
             INSERT INTO hist.reading_log VALUES('r2','c',100,'read','{}','{}',NULL);
             INSERT INTO sync_op_stream(kind,event_id) VALUES('review','rv1'),('reading','r2');",
        )?;
        let ok = reset(db, "c", "resetReview", json!({}))?;
        let token = ok["undoToken"].as_str().ok_or("缺少 undoToken")?.to_owned();
        db.execute(
            "UPDATE review_cards SET enabled=0,stage=2,reps=4,state=?1,due_at=600 WHERE node_id='c'",
            [LEARNED],
        )?;
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_clear BEFORE DELETE ON node_tags \
             WHEN OLD.node_id='c' AND OLD.tag='leech' BEGIN SELECT RAISE(ABORT,'boom'); END;",
        )?;
        assert!(reset(db, "c", "clearAlgorithm", json!({})).is_err());
        db.execute_batch("DROP TRIGGER fail_clear")?;
        assert_eq!(
            db.query_row("SELECT priority FROM nodes WHERE id='c'", [], |r| r
                .get::<_, i64>(0))?,
            9
        );
        assert_eq!(
            count(
                db,
                "SELECT count(*) FROM hist.review_log WHERE node_id=?",
                "c"
            )?,
            1
        );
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
                "SELECT count(*) FROM node_tags WHERE node_id=? AND tag IN ('leech','later')",
                "c"
            )?,
            2
        );
        assert_eq!(count(db, "SELECT count(*) FROM hist.study_operations WHERE node_id=? AND session_id='study-clear-v1'", "c")?, 0);
        assert!(setting(db, "mobileResetUndo")
            .unwrap_or_default()
            .contains(&token));
        assert_eq!(
            db.query_row(
                "SELECT stage FROM review_cards WHERE node_id='c'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            2
        );

        // 撤销中途失败：排程、原操作状态与撤销凭据全部回滚
        let res = reset(db, "m", "resetTodo", json!({}))?;
        let token2 = res["undoToken"]
            .as_str()
            .ok_or("缺少 undoToken")?
            .to_owned();
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_undo BEFORE INSERT ON settings \
             WHEN NEW.key='todoAdjustment:m' BEGIN SELECT RAISE(ABORT,'boom'); END;",
        )?;
        assert!(undo(db, "m", &token2, NOW + 100).is_err());
        db.execute_batch("DROP TRIGGER fail_undo")?;
        let state: (i64, i64, i64) = db.query_row(
            "SELECT enabled,due_at,reps FROM reading_state WHERE node_id='m'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(state, (1, due(NOW)?, 0));
        assert_eq!(setting(db, "todoAdjustment:m"), None);
        assert_eq!(count(db, "SELECT count(*) FROM hist.study_operations WHERE node_id=? AND undone_at IS NOT NULL", "m")?, 0);
        assert_eq!(count(db, "SELECT count(*) FROM hist.study_operations WHERE node_id=? AND json_extract(after_state,'$.compensation')=1", "m")?, 0);
        assert!(setting(db, "mobileResetUndo")
            .unwrap_or_default()
            .contains(&token2));
        let restored = undo(db, "m", &token2, NOW + 200)?;
        assert_eq!(restored["card"]["readingReps"], 4);
        assert_eq!(restored["card"]["readingDueAt"], 111);
        Ok(())
    })
}

#[path = "mobile_reset_receipts_tests.rs"]
mod receipts_tests;
