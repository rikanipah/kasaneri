use super::*;
use crate::connection::LibraryConn;
use crate::mobile::call;
use serde_json::json;

type Test = Result<(), Box<dyn std::error::Error>>;

const T0: i64 = 1_778_443_200_000;
const EXPECTED: &str = "{\"stability\":2.30649995803833,\"difficulty\":2.118000030517578,\"dueAt\":\"2026-05-10T20:10:38.624Z\",\"lastReviewAt\":\"2026-05-10T20:00:00.000Z\",\"state\":1,\"scheduleStatus\":\"learning\",\"cardId\":\"c1\",\"reps\":1,\"lapses\":0,\"scheduledDays\":0,\"learningStep\":1,\"finalIntervalDays\":0.0073914814814814815,\"dayLearning\":0}";

#[test]
fn replays_new_card_facts_and_rejects_invalid_input() -> Test {
    let dir = std::env::temp_dir().join(format!("kn-clear-replay-{}", uuid::Uuid::new_v4()));
    let mut lib = LibraryConn::open(&dir, true)?;
    call(
        &mut lib.conn,
        "mobileCardSave",
        json!({"id":"c1","kind":"cloze","title":"c1","content":"问题","answer":"答案",
                "parentId":"folder:unfiled","folderId":"folder:unfiled","tags":[],"updatedAt":T0}),
    )?;
    let db = &lib.conn;
    assert!(replay(
        db,
        "c1",
        &[json!({"eventId":" ","at":T0,"rating":3})],
        "Asia/Shanghai"
    )
    .is_err());
    assert!(replay(
        db,
        "c1",
        &[json!({"eventId":"e1","at":T0,"rating":5})],
        "Asia/Shanghai"
    )
    .is_err());
    assert!(replay(
        db,
        "c1",
        &[
            json!({"eventId":"e1","at":T0,"rating":3}),
            json!({"eventId":"e1","at":T0 + 1,"rating":3})
        ],
        "Asia/Shanghai"
    )
    .is_err());
    assert!(replay(
        db,
        "c1",
        &[
            json!({"eventId":"e1","at":T0 + 1,"rating":3}),
            json!({"eventId":"e2","at":T0,"rating":3})
        ],
        "Asia/Shanghai"
    )
    .is_err());
    let logged: i64 = db.query_row("SELECT count(*) FROM hist.review_log", [], |r| r.get(0))?;
    assert_eq!(logged, 0);
    replay(
        db,
        "c1",
        &[json!({"eventId":"e1","at":T0,"rating":3})],
        "Asia/Shanghai",
    )?;
    let state: String = db.query_row(
        "SELECT state FROM review_cards WHERE node_id='c1'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(state, EXPECTED);
    let (stage, due, step, day, revision, updated, version): (i64, i64, i64, i64, i64, i64, String) = db.query_row(
            "SELECT stage,due_at,learning_step,day_learning,revision,updated_at,algorithm_version FROM review_cards WHERE node_id='c1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )?;
    assert_eq!(
        (stage, due, step, day, revision, updated),
        (1, 1_778_443_838_624, 1, 0, 1, T0)
    );
    assert_eq!(version, "ts-fsrs/6.0.0:FSRS-6");
    let details: String = db.query_row(
        "SELECT details FROM hist.review_log WHERE event_id='e1'",
        [],
        |r| r.get(0),
    )?;
    assert!(details.contains("\"clearReplay\":true"));
    assert!(details.contains("\"deckId\":\"review-deck:default\""));
    drop(lib);
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}
