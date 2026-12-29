use super::*;
use kn_domain::study_day::DAY_MS;

fn card(id: &str, deck: &str, interval: f64) -> Candidate {
    Candidate {
        id: id.into(),
        deck: deck.into(),
        preset: deck.into(),
        before: 20 * DAY_MS,
        eligible: true,
        base: 0,
        reps: 1,
        interval,
        maximum: 36500,
        easy_days: vec![],
    }
}

fn fixture() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE review_cards(node_id TEXT PRIMARY KEY,review_deck_id TEXT,due_at INTEGER,enabled INTEGER,eligible INTEGER,stage INTEGER);
    CREATE TABLE card_relations(parent_id TEXT,child_id TEXT);
    CREATE TABLE nodes(id TEXT PRIMARY KEY,parent_id TEXT,deleted_at INTEGER);
    CREATE TABLE card_dependency_overrides(dependent_id TEXT,prerequisite_id TEXT,mode TEXT);")?;
    Ok(db)
}

fn run(db: &Connection, cards: &[Candidate]) -> KnResult<HashMap<String, i64>> {
    let presets = HashMap::from([
        ("p".into(), "p".into()),
        ("child".into(), "p".into()),
        ("q".into(), "q".into()),
    ]);
    plan(db, cards, &presets, 0, 0, Some(&TzSpec::OffsetMinutes(0)))
}

#[test]
fn shared_preset_removes_only_eligible_old_load() -> KnResult<()> {
    let db = fixture().map_err(map_sql_err)?;
    db.execute_batch("INSERT INTO review_cards VALUES ('a','child',172800000,1,1,2),('other','q',172800000,1,1,2),('off','p',172800000,0,1,2);").map_err(map_sql_err)?;
    let mut a = card("a", "p", 3.0);
    a.deck = "child".into();
    a.before = 2 * DAY_MS;
    // 固定种子 a|1|3 抽到约 0.224，空载时落在 [2,4] 的首日。
    assert_eq!(run(&db, std::slice::from_ref(&a))?["a"], 2);
    db.execute(
        "UPDATE review_cards SET node_id='other-child' WHERE node_id='a'",
        [],
    )
    .map_err(map_sql_err)?;
    a.eligible = false;
    assert_eq!(run(&db, &[a])?["a"], 3);
    Ok(())
}

#[test]
fn fixed_window_first_and_planned_relation_replaces_old_day() -> KnResult<()> {
    let db = fixture().map_err(map_sql_err)?;
    db.execute_batch("INSERT INTO review_cards VALUES ('fixed','q',1728000000,1,1,2);")
        .map_err(map_sql_err)?;
    let mut cards = [card("a", "p", 3.0), card("fixed", "q", 2.0)];
    assert_eq!(run(&db, &cards)?["a"], 2);
    db.execute(
        "INSERT INTO card_dependency_overrides VALUES ('fixed','a','require')",
        [],
    )
    .map_err(map_sql_err)?;
    let result = run(&db, &cards)?;
    assert_eq!(result["fixed"], 2);
    assert_eq!(result["a"], 3);
    db.execute("DELETE FROM card_dependency_overrides", [])
        .map_err(map_sql_err)?;
    cards[1] = card("fixed", "p", 2.0);
    assert_eq!(run(&db, &cards)?["a"], 3);
    Ok(())
}

#[test]
fn fixed_only_needs_no_tables() -> KnResult<()> {
    let db = Connection::open_in_memory().map_err(map_sql_err)?;
    let mut c = card("one", "p", 20.0);
    c.maximum = 1;
    assert_eq!(run(&db, &[c])?["one"], 1);
    Ok(())
}
