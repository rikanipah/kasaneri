use super::*;

type Test = Result<(), Box<dyn std::error::Error>>;

fn fixture() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        INSERT INTO settings VALUES('studySettings','{}');",
    )?;
    Ok(db)
}

fn status(db: &mut Connection) -> KnResult<Value> {
    run(db, &json!({"storageSession":"mock-A","action":"status"}))
}

fn save(db: &mut Connection, patch: Value) -> KnResult<Value> {
    run(
        db,
        &json!({"storageSession":"mock-A","action":"save","patch":patch}),
    )
}

#[test]
fn read_only_and_scoped_to_connection() -> Test {
    let mut a = fixture()?;
    let mut b = fixture()?;
    let initial = json!({"sync":{"enabled":false,"connected":false,"independent":false,"identityKnown":false,
        "libraryPaused":false,"librarySyncEnabled":true}});
    a.execute_batch("PRAGMA query_only=ON")?;
    assert_eq!(status(&mut a)?, initial);
    a.execute_batch("PRAGMA query_only=OFF")?;
    let paused = save(&mut a, json!({"libraryPaused":true}))?;
    assert_eq!(paused["sync"]["libraryPaused"], true);
    assert_eq!(paused["sync"]["librarySyncEnabled"], true);
    assert_eq!(status(&mut a)?, paused);
    assert_eq!(status(&mut b)?, initial);
    let changes = a.total_changes();
    assert_eq!(save(&mut a, json!({"libraryPaused":true}))?, paused);
    assert_eq!(a.total_changes(), changes);
    Ok(())
}

#[test]
fn settings_cannot_establish_identity() -> Test {
    let mut db = fixture()?;
    let unknown = status(&mut db)?;
    assert_eq!(unknown["sync"]["independent"], false);
    assert_eq!(unknown["sync"]["identityKnown"], false);
    for config in [
        json!({}),
        json!({"enabled":false,"startEnabled":false,"peers":[]}),
        json!({"enabled":true,"peers":["private"]}),
        json!({"identityKnown":true,"independent":true,"sharedId":"fake"}),
    ] {
        db.execute(
            "INSERT OR REPLACE INTO settings VALUES('syncSettings',?1)",
            [config.to_string()],
        )?;
        assert_eq!(status(&mut db)?, unknown);
    }
    db.execute_batch(
        "INSERT INTO settings VALUES('localRestoreGeneration','old'),('syncContentAck:peer','old')",
    )?;
    assert_eq!(status(&mut db)?, unknown);
    Ok(())
}

#[test]
fn never_echoes_or_replaces_desktop_fields() -> Test {
    let mut db = fixture()?;
    let mut config = json!({"enabled":true,"startEnabled":true,"peers":["private-address"],
        "port":38641,"extra":{"nested":"secret"},"passphrase":"hidden"});
    db.execute(
        "INSERT INTO settings VALUES('syncSettings',?1),('syncSecret','private'),
        ('syncOpIndexId','local'),('settingsLocalDeviceId','device')",
        [config.to_string()],
    )?;
    let result = save(
        &mut db,
        json!({"libraryPaused":true,"librarySyncEnabled":false}),
    )?;
    assert_eq!(
        result,
        json!({"sync":{"enabled":false,"connected":false,"independent":false,"identityKnown":false,
        "libraryPaused":true,"librarySyncEnabled":false}})
    );
    assert_eq!(status(&mut db)?, result);
    config["libraryPaused"] = json!(true);
    config["librarySyncEnabled"] = json!(false);
    let raw: String = db.query_row(
        "SELECT value FROM settings WHERE key='syncSettings'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&raw)?, config);
    let untouched:i64=db.query_row("SELECT count(*) FROM settings WHERE (key,value) IN
        (('syncSecret','private'),('syncOpIndexId','local'),('settingsLocalDeviceId','device'),('studySettings','{}'))",[],|r|r.get(0))?;
    assert_eq!(untouched, 4);
    Ok(())
}

#[test]
fn both_preferences_round_trip_without_network() -> Test {
    let mut db = fixture()?;
    for (patch, paused, allowed) in [
        (json!({"libraryPaused":true}), true, true),
        (json!({"librarySyncEnabled":false}), true, false),
        (json!({"libraryPaused":false}), false, false),
        (json!({"librarySyncEnabled":true}), false, true),
    ] {
        let expected = json!({"sync":{"enabled":false,"connected":false,"independent":false,"identityKnown":false,
            "libraryPaused":paused,"librarySyncEnabled":allowed}});
        assert_eq!(save(&mut db, patch)?, expected);
        assert_eq!(status(&mut db)?, expected);
    }
    let raw: String = db.query_row(
        "SELECT value FROM settings WHERE key='syncSettings'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(
        serde_json::from_str::<Value>(&raw)?,
        json!({"libraryPaused":false,"librarySyncEnabled":true})
    );
    Ok(())
}

#[test]
fn invalid_requests_never_write() -> Test {
    let mut db = fixture()?;
    let before = db.total_changes();
    for patch in [
        json!({}),
        json!([]),
        json!({"enabled":true}),
        json!({"enabled":false}),
        json!({"libraryPaused":false,"enabled":true}),
        json!({"libraryPaused":"true"}),
        json!({"librarySyncEnabled":0}),
        json!({"libraryPaused":true,"peers":[]}),
        json!({"sharedId":"fake"}),
        json!({"independent":true}),
        json!({"libraryPaused":true,"identityKnown":true}),
        json!({"syncSecret":"hidden"}),
    ] {
        assert!(save(&mut db, patch).is_err());
    }
    for input in [
        json!({"action":"status","patch":{}}),
        json!({"action":"save","enabled":true,"patch":{"libraryPaused":true}}),
        json!({"action":"connect"}),
    ] {
        assert!(run(&mut db, &input).is_err());
    }
    assert_eq!(db.total_changes(), before);
    Ok(())
}

#[test]
fn rejects_corrupt_config_and_rolls_back_failed_patch() -> Test {
    let mut db = fixture()?;
    for raw in ["hidden-invalid", "[]", r#"{"libraryPaused":1}"#] {
        db.execute(
            "INSERT OR REPLACE INTO settings VALUES('syncSettings',?1)",
            [raw],
        )?;
        assert!(status(&mut db).is_err());
        assert!(save(&mut db, json!({"libraryPaused":true})).is_err());
        assert_eq!(
            db.query_row(
                "SELECT value FROM settings WHERE key='syncSettings'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            raw
        );
    }
    db.execute_batch("DELETE FROM settings WHERE key='syncSettings';
        CREATE TRIGGER reject_second BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT,'hidden-trigger'); END;")?;
    let before = status(&mut db)?;
    let Err(error) = save(
        &mut db,
        json!({"libraryPaused":true,"librarySyncEnabled":false}),
    ) else {
        return Err("expected failed update".into());
    };
    assert!(!error.to_string().contains("hidden-trigger"));
    assert_eq!(status(&mut db)?, before);
    Ok(())
}

#[test]
fn mounted_generation_tracks_only_the_open_library() -> Test {
    let mut db = fixture()?;
    let request = json!({"action":"status"});
    assert!(with_generation(&mut db, &request)?["sync"]["restoreGeneration"].is_null());
    let id = "a".repeat(64);
    db.execute(
        "INSERT INTO settings VALUES('localRestoreGeneration',?1)",
        [json!(id).to_string()],
    )?;
    assert_eq!(
        with_generation(&mut db, &request)?["sync"]["restoreGeneration"],
        id
    );
    db.execute(
        "UPDATE settings SET value='bad' WHERE key='localRestoreGeneration'",
        [],
    )?;
    assert_eq!(
        with_generation(&mut db, &request)?["sync"]["invalidGeneration"],
        true
    );
    Ok(())
}
