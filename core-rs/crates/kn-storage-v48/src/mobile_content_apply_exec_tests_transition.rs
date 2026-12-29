//! 挂载端内容应用执行单测：改型过渡与阅读点移动用例（由 `mobile_content_apply_exec_tests` 拆分子模块）。
use super::*;

fn schedule_json(
    review_enabled: i64,
    due_at: i64,
    interval_ms: i64,
    reps: i64,
    last: Value,
) -> Value {
    json!({
        "reading": {
            "enabled": 1,
            "due_at": due_at,
            "interval_ms": interval_ms,
            "reps": reps,
            "last_read_at": last,
        },
        "review": {
            "enabled": review_enabled,
            "due_at": 100,
            "stage": 0,
            "state": "{\"learningStep\":0}",
            "algorithm_version": "ts-fsrs/6.0.0:FSRS-6",
            "day_learning": 0,
        },
        "leech": false,
        "hold": false,
        "buried": false,
    })
}

fn transition_value(
    folder: &str,
    kind: &str,
    title: &str,
    content: &str,
    answer: &str,
    edge: Value,
) -> Value {
    json!({
        "kind": kind,
        "parentId": folder,
        "sourceId": null,
        "title": title,
        "content": content,
        "answer": answer,
        "anchor": null,
        "position": 1,
        "priority": 5,
        "priorityScale": "ascending-v1",
        "kindTransition": edge,
    })
}

#[test]
fn kind_transition_forward_and_reverse_restore_schedule() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(db, &folder, "trans-card", "改型卡", "front")?;
        db.execute(
            "UPDATE nodes SET kind='cloze',content='front',answer='back',content_objects='[]',answer_objects='[]' WHERE id='trans-card'",
            [],
        )?;
        db.execute(
            "INSERT OR REPLACE INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled) VALUES('trans-card',100,5,2,50,1)",
            [],
        )?;
        db.execute(
            "INSERT OR REPLACE INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,day_learning) \
             VALUES('trans-card','fsrs','ts-fsrs/6.0.0:FSRS-6','{\"learningStep\":0}',100,1,0,0,0,0)",
            [],
        )?;
        let origin = json!({"read": 1, "later": 2, "sort": 3, "paused": false});
        db.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('todoOrigin:trans-card',?1)",
            [serde_json::to_string(&origin)?],
        )?;
        db.execute(
            "DELETE FROM sync_content_dirty WHERE node_id='trans-card'",
            [],
        )?;

        let original_schedule = schedule_json(1, 100, 5, 2, json!(50));
        let original_todo = json!([origin, null, null]);
        let before = crate::mobile_point_exchange::sha_json(&json!([
            "trans-card",
            null,
            original_schedule,
            original_todo,
        ]));
        let due = 999_i64;
        let next_schedule = schedule_json(0, due, 0, 0, Value::Null);
        let after = crate::mobile_point_exchange::sha_json(&json!([
            "trans-card",
            null,
            next_schedule,
            [origin, null, null],
        ]));
        let event = "11111111-1111-1111-1111-111111111111";
        let edge = json!({
            "event": event,
            "before": before,
            "after": after,
            "due": due,
            "reverse": false,
            "origin": origin,
            "checksum": "0".repeat(64),
        });
        let value = transition_value(&folder, "material", "改型卡", "front", "", edge.clone());
        let version = version_for("trans-card", &[], value.clone())?;
        let version_id = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        insert_version_row(db, &version_id, "trans-card", &[], &value)?;

        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 1);
        assert_eq!(result["degraded"], json!([]));
        let (kind, answer): (String, String) = db.query_row(
            "SELECT kind,answer FROM nodes WHERE id='trans-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(kind, "material");
        assert_eq!(answer, "");
        let (enabled, due_at, interval_ms, reps, last_read): (
            i64,
            i64,
            i64,
            i64,
            Option<i64>,
        ) = db.query_row(
            "SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id='trans-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        assert_eq!(
            (enabled, due_at, interval_ms, reps, last_read),
            (1, due, 0, 0, None)
        );
        let review_enabled: i64 = db.query_row(
            "SELECT enabled FROM review_cards WHERE node_id='trans-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(review_enabled, 0);
        let saved_prior: String = db.query_row(
            "SELECT value FROM settings WHERE key='kindPrior:trans-card'",
            [],
            |r| r.get(0),
        )?;
        let saved_prior: Value = serde_json::from_str(&saved_prior)?;
        assert_eq!(saved_prior["event"], json!(event));
        assert_eq!(saved_prior["reading"], original_schedule["reading"]);
        assert_eq!(saved_prior["todo"], json!([origin, null, null]));
        let saved_edge: String = db.query_row(
            "SELECT value FROM settings WHERE key='kindTransition:trans-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&saved_edge)?, edge);
        let saved_origin: String = db.query_row(
            "SELECT value FROM settings WHERE key='todoOrigin:trans-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&saved_origin)?, origin);
        let extras: i64 = db.query_row(
            "SELECT count(*) FROM settings WHERE key IN ('todoAdjustment:trans-card','readingPendingGrade:trans-card')",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(extras, 0);

        let reverse_edge = json!({
            "event": event,
            "before": before,
            "after": after,
            "due": due,
            "reverse": true,
            "origin": origin,
            "checksum": "0".repeat(64),
        });
        let reverse_value = transition_value(
            &folder,
            "cloze",
            "改型卡",
            "front",
            "back",
            reverse_edge.clone(),
        );
        let reverse_version = version_for(
            "trans-card",
            std::slice::from_ref(&version_id),
            reverse_value.clone(),
        )?;
        let reverse_id = reverse_version["id"]
            .as_str()
            .ok_or("缺少反向版本号")?
            .to_owned();
        insert_version_row(
            db,
            &reverse_id,
            "trans-card",
            std::slice::from_ref(&version_id),
            &reverse_value,
        )?;
        let back = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(back["applied"], 1);
        assert_eq!(back["degraded"], json!([]));
        let (enabled, due_at, interval_ms, reps, last_read): (
            i64,
            i64,
            i64,
            i64,
            Option<i64>,
        ) = db.query_row(
            "SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id='trans-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        assert_eq!(
            (enabled, due_at, interval_ms, reps, last_read),
            (1, 100, 5, 2, Some(50))
        );
        let review_enabled: i64 = db.query_row(
            "SELECT enabled FROM review_cards WHERE node_id='trans-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(review_enabled, 1);
        let kind: String =
            db.query_row("SELECT kind FROM nodes WHERE id='trans-card'", [], |r| {
                r.get(0)
            })?;
        assert_eq!(kind, "cloze");
        let prior_left: i64 = db.query_row(
            "SELECT count(*) FROM settings WHERE key='kindPrior:trans-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(prior_left, 0);
        let saved_edge: String = db.query_row(
            "SELECT value FROM settings WHERE key='kindTransition:trans-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&saved_edge)?, reverse_edge);
        Ok(())
    })
}

#[test]
fn reading_point_move_shifts_answer_points_and_writes_receipt() -> TR<()> {
    run(|db| {
        let folder = create_folder(db)?;
        create_card(db, &folder, "pt-card", "点卡", "front")?;
        db.execute(
            "UPDATE nodes SET kind='cloze',content='front',answer='answer',content_objects='[]',answer_objects='[]' WHERE id='pt-card'",
            [],
        )?;
        let raw_points = json!([{
            "id": "p1",
            "name": "要点",
            "section": "answer",
            "ranges": [{"start": 0, "end": 2}],
        }]);
        db.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('cardReadingPoints:pt-card',?1)",
            [serde_json::to_string(&raw_points)?],
        )?;
        db.execute("DELETE FROM sync_content_dirty WHERE node_id='pt-card'", [])?;
        let value = json!({
            "kind": "material",
            "parentId": folder,
            "sourceId": null,
            "title": "点卡",
            "content": "front\n\n---\n\nanswer",
            "answer": "",
            "anchor": null,
            "position": 1,
            "priority": 5,
        });
        let version = version_for("pt-card", &[], value.clone())?;
        let version_id = version["id"].as_str().ok_or("缺少版本号")?.to_owned();
        insert_version_row(db, &version_id, "pt-card", &[], &value)?;

        let result = op(db, "mobileContentApplyPending", json!({}))?;
        assert_eq!(result["applied"], 1);
        assert_eq!(result["degraded"], json!([]));
        let expected = json!([{
            "id": "p1",
            "name": "要点",
            "section": "question",
            "ranges": [{"start": 12, "end": 14}],
        }]);
        let points: String = db.query_row(
            "SELECT value FROM settings WHERE key='cardReadingPoints:pt-card'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(serde_json::from_str::<Value>(&points)?, expected);
        let receipt: String = db.query_row(
            "SELECT value FROM settings WHERE key='kindPointMove:pt-card'",
            [],
            |r| r.get(0),
        )?;
        let receipt: Value = serde_json::from_str(&receipt)?;
        assert_eq!(receipt["version"], json!(version_id));
        assert_eq!(
            receipt["original"],
            json!(crate::mobile_point_exchange::sha_json(&json!([
                "front", "answer"
            ])))
        );
        assert_eq!(
            receipt["points"],
            json!(crate::mobile_point_exchange::sha_json(&expected))
        );
        let history: String = db.query_row(
            "SELECT value FROM settings WHERE key='syncPointHistoryV1:pt-card'",
            [],
            |r| r.get(0),
        )?;
        let history: Value = serde_json::from_str(&history)?;
        assert_eq!(history["events"].as_array().map(Vec::len), Some(2));
        let (kind, content, answer): (String, String, String) = db.query_row(
            "SELECT kind,content,answer FROM nodes WHERE id='pt-card'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(kind, "material");
        assert_eq!(content, "front\n\n---\n\nanswer");
        assert_eq!(answer, "");
        Ok(())
    })
}
