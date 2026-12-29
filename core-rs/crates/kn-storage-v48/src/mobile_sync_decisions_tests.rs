use super::super::apply_ops;
use super::super::tests::{
    cleanup, fixture, reading_op, review_op, Test, READING_NODE, REVIEW_NODE,
};
use super::*;

fn seed(
    db: &mut Connection,
    review: bool,
) -> Result<(Value, Value, String), Box<dyn std::error::Error>> {
    let at = now_millis() - 100000;
    let make = |name: &str, t| {
        if review {
            review_op(name, REVIEW_NODE, t, None, t)
        } else {
            reading_op(name, READING_NODE, t, None)
        }
    };
    let a = make("event-local-001", at);
    let b = make("event-remote-002", at + 1000);
    assert_eq!(apply_ops(db, &json!({"ops":[a]}))?["applied"], 1);
    let result = apply_ops(db, &json!({"ops":[b]}))?;
    assert_eq!(
        result["conflicts"].as_array().map(Vec::len),
        Some(1),
        "{result}"
    );
    let key = db.query_row(
        "SELECT key FROM settings WHERE key GLOB 'syncConflictRecord:*'",
        [],
        |r| r.get(0),
    )?;
    Ok((a, b, key))
}

#[test]
fn schedule_resolution_archive_and_stale_selection() -> Test {
    for review in [true, false] {
        let (mut lib, dir) = fixture()?;
        let db = &mut lib.conn;
        let (a, b, key) = seed(db, review)?;
        let mut args =
            json!({"id":key,"choice":"incoming","localOpId":"stale","remoteOpId":b["id"]});
        assert!(resolve(db, &args).is_err());
        assert_eq!(collect(db)?, json!([]));
        args["localOpId"] = a["id"].clone();
        if review {
            let remote = json!({"pair":[a["id"],b["id"]],"operationId":b["id"],"at":now_millis()});
            assert_eq!(apply(db, &json!({"decisions":[remote]}))?["applied"], 1);
        }
        if !review {
            assert_eq!(resolve(db, &args)?["operationId"], b["id"]);
        }
        if !review {
            assert_eq!(collect(db)?[0]["operationId"], b["id"]);
        }
        if !review {
            assert_eq!(
                get_setting_json(db, &key)?.ok_or("record")?["archived"],
                true
            );
        }
        if !review {
            assert!(resolve(db, &args).is_err());
        }
        cleanup(lib, &dir)?;
    }
    Ok(())
}

#[test]
fn remote_choice_repeat_dispute_and_reselection() -> Test {
    let (mut lib, dir) = fixture()?;
    let db = &mut lib.conn;
    let (a, b, key) = seed(db, true)?;
    let choice =
        |op: &Value| json!({"pair":[a["id"],b["id"]],"operationId":op["id"],"at":now_millis()});
    let remote = choice(&a);
    let req = json!({"decisions":[remote]});
    db.execute_batch("CREATE TEMP TRIGGER fail_decision BEFORE INSERT ON settings WHEN NEW.key GLOB 'syncDecision:*' BEGIN SELECT RAISE(ABORT,'blocked'); END")?;
    assert!(apply(db, &req).is_err());
    assert_eq!(
        effects::read_review_card_state(db, REVIEW_NODE)?.as_deref(),
        b["afterState"].as_str()
    );
    db.execute_batch("DROP TRIGGER fail_decision")?;
    assert_eq!(apply(db, &req)?, json!({"applied":1,"errors":[]}));
    assert_eq!(
        effects::read_review_card_state(db, REVIEW_NODE)?.as_deref(),
        a["afterState"].as_str()
    );
    assert_eq!(apply(db, &req)?, json!({"applied":0,"errors":[]}));
    assert_eq!(
        get_setting_json(db, &key)?.ok_or("record")?["archived"],
        true
    );
    let reverse = apply(db, &json!({"decisions":[choice(&b)]}))?;
    assert_eq!(reverse["errors"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        get_setting_json(db, &key)?.ok_or("record")?["archived"],
        false
    );
    resolve(
        db,
        &json!({"id":key,"choice":"incoming","localOpId":a["id"],"remoteOpId":b["id"]}),
    )?;
    assert_eq!(collect(db)?[0]["round"], 1);
    assert_eq!(collect(db)?[0]["operationId"], b["id"]);
    assert_eq!(apply(db, &req)?["applied"], 0);
    assert!(apply(db, &json!({"decisions":vec![remote;201]})).is_err());
    cleanup(lib, &dir)
}
