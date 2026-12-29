use super::*;
type TestResult = Result<(), Box<dyn std::error::Error>>;

fn fixture() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE settings_meta(key TEXT PRIMARY KEY,updated_at INTEGER,device_id TEXT,value_hash TEXT,ancestors TEXT);
        CREATE TABLE review_decks(id TEXT PRIMARY KEY,deleted_at INTEGER);
        CREATE TABLE nodes(id TEXT PRIMARY KEY,kind TEXT,deleted_at INTEGER);
        CREATE TABLE deck_settings(folder_id TEXT PRIMARY KEY,overrides TEXT,updated_at INTEGER);
        INSERT INTO review_decks VALUES('a',NULL),('b',NULL),('gone',1);
        INSERT INTO nodes VALUES('folder','folder',NULL);
        INSERT INTO settings VALUES('studySettings','{}');
        INSERT INTO deck_settings VALUES('a','{}',1);",
    )?;
    Ok(db)
}

#[test]
fn profiles_commit_global_and_two_decks() -> TestResult {
    let mut db = fixture()?;
    let settings = json!({"fsrsVersion":"FSRS-6","fsrsWeights":vec![1.0;21]});
    let result = save_profiles(
        &mut db,
        &json!({"settings":settings,"now":42,"decks":[
            {"id":"a","overrides":{"desiredRetention":0.91}},
            {"id":"b","overrides":{"desiredRetention":0.92}}
        ]}),
    )?;
    assert_eq!(result["ok"], true);
    let stored: String = db.query_row(
        "SELECT value FROM settings WHERE key='studySettings'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&stored)?, settings);
    for (id, retention) in [("a", 0.91), ("b", 0.92)] {
        let row: (String, i64) = db.query_row(
            "SELECT overrides,updated_at FROM deck_settings WHERE folder_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(row, (json!({"desiredRetention":retention}).to_string(), 42));
    }
    Ok(())
}

#[test]
fn profiles_roll_back_global_and_clear_on_invalid_second_deck() -> TestResult {
    let mut db = fixture()?;
    for bad in [
        json!({"id":"folder","overrides":null}),
        json!({"id":"gone","overrides":{}}),
        json!({"id":"a","overrides":null}),
        json!({"id":"b"}),
        json!({"id":"b","overrides":{"fsrsWeights":[1]}}),
    ] {
        let args = json!({"settings":{"dayStartHour":4},"decks":[{"id":"a","overrides":null},bad]});
        assert!(matches!(
            save_profiles(&mut db, &args),
            Err(KnError::InvalidInput(_))
        ));
        let unchanged:bool=db.query_row("SELECT (SELECT value FROM settings WHERE key='studySettings')='{}' AND EXISTS(SELECT 1 FROM deck_settings WHERE folder_id='a' AND updated_at=1)",[],|r|r.get(0))?;
        assert!(unchanged);
    }
    Ok(())
}

#[test]
fn profiles_require_changes_and_share_outer_transaction() -> TestResult {
    let mut db = fixture()?;
    for args in [json!({"decks":[]}), json!({"settings":{"fsrsWeights":[1]}})] {
        assert!(matches!(
            save_profiles(&mut db, &args),
            Err(KnError::InvalidInput(_))
        ));
    }
    let tx = db.transaction()?;
    apply_profiles(&tx, &json!({"decks":[{"id":"a","overrides":{}}]}))?;
    let count = |db: &Connection| {
        db.query_row("SELECT count(*) FROM deck_settings", [], |r| {
            r.get::<_, i64>(0)
        })
    };
    assert_eq!(count(&tx)?, 0);
    tx.rollback()?;
    assert_eq!(count(&db)?, 1);
    Ok(())
}

const REVIEW: &str = "review-deck:default";

fn reset_fixture(ascending: bool) -> rusqlite::Result<Connection> {
    let db = fixture()?;
    if ascending {
        db.execute_batch(
            "ALTER TABLE nodes ADD COLUMN priority INTEGER
             CONSTRAINT nodes_priority_v48 CHECK(priority IS NULL OR priority BETWEEN 0 AND 10);",
        )?;
    }
    db.execute_batch(
        "INSERT INTO review_decks VALUES('review-deck:default',NULL),('review-deck:empty',NULL);
         INSERT INTO nodes(id,kind,deleted_at) VALUES('review-deck:folder-only','folder',NULL);
         INSERT INTO deck_settings VALUES('review-deck:default','{\"desiredRetention\":0.85}',1),
             ('folder','{}',1),('review-deck:folder-only','{}',1);",
    )?;
    Ok(db)
}

fn reset_state(db: &Connection) -> rusqlite::Result<(bool, Option<String>, i64)> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM deck_settings WHERE folder_id=?1),
                (SELECT value FROM settings WHERE key='deckSyncReset:'||?1),
                (SELECT count(*) FROM settings WHERE key GLOB 'deckSyncReset:*')",
        [REVIEW],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
}

#[test]
fn single_reset_requires_live_review_deck_new_layout_and_deleted_row() -> TestResult {
    for ascending in [false, true] {
        let mut db = reset_fixture(ascending)?;
        for id in ["folder", "review-deck:folder-only", "review-deck:empty"] {
            save_deck_settings(&mut db, &json!({"id":id,"overrides":null}))?;
        }
        assert_eq!(reset_state(&db)?, (true, None, 0));
        save_deck_settings(&mut db, &json!({"id":REVIEW,"overrides":null}))?;
        let expected = if ascending {
            (false, Some("true".to_owned()), 1)
        } else {
            (false, None, 0)
        };
        assert_eq!(reset_state(&db)?, expected);
        let before = db.total_changes();
        save_deck_settings(&mut db, &json!({"id":REVIEW,"overrides":{}}))?;
        assert_eq!(db.total_changes(), before);
        assert_eq!(reset_state(&db)?, expected);
    }
    Ok(())
}

#[test]
fn batch_and_reschedule_reset_follow_caller_transaction() -> TestResult {
    let mut db = reset_fixture(true)?;
    let clear = json!({"id":REVIEW,"overrides":{}});
    let args = json!({"decks":[clear]});
    let pending = (false, Some("true".to_owned()), 1);
    let tx = db.transaction()?;
    apply_profiles(&tx, &args)?;
    assert_eq!(reset_state(&tx)?, pending);
    tx.rollback()?;
    assert_eq!(reset_state(&db)?, (true, None, 0));
    let bad = json!({"decks":[clear,{"id":"gone","overrides":null}]});
    assert!(save_profiles(&mut db, &bad).is_err());
    assert_eq!(reset_state(&db)?, (true, None, 0));
    save_profiles(&mut db, &args)?;
    assert_eq!(reset_state(&db)?, pending);
    Ok(())
}

#[test]
fn rejected_reset_marker_rolls_back_deletion() -> TestResult {
    let mut db = reset_fixture(true)?;
    db.execute_batch(
        "CREATE TRIGGER block_reset BEFORE INSERT ON settings
         WHEN NEW.key GLOB 'deckSyncReset:*' BEGIN SELECT RAISE(IGNORE); END;",
    )?;
    assert!(save_deck_settings(&mut db, &json!({"id":REVIEW,"overrides":null})).is_err());
    assert_eq!(reset_state(&db)?, (true, None, 0));
    Ok(())
}
