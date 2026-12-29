//! 使用收据交换测试的隔离库，逐次检查裁决与交换的持久化结果。
use super::*;
fn seed(db: &mut Connection) -> Result<Value, Box<dyn std::error::Error>> {
    save(db, "card")?;
    clear(db, "card", NOW)?;
    let c = collect(db)?[0]["clearId"].clone();
    let fact = json!({"clearId":c,"disputed":false,"fact":{"cardId":"card","eventId":"offline-1","at":NOW+1,"rating":3,"undoneAt":null,"seen":{"clearId":null,"previous":null}}});
    put_fact(db, &fact)?;
    Ok(fact)
}
fn put_fact(db: &Connection, f: &Value) -> Test {
    let key = format!(
        "clearRatingPending:{}",
        f["fact"]["eventId"].as_str().ok_or("eventId")?
    );
    db.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)",
        [key, f.to_string()],
    )?;
    Ok(())
}
fn choice(db: &mut Connection, what: &str) -> kn_kernel::KnResult<Value> {
    let item = call(db, "mobileClearRatingsList", json!({}))?;
    Ok(json!({"cardId":"card","choice":what,"token":item[0]["token"],"tz":TZ}))
}
fn decide(db: &mut Connection, args: &Value) -> kn_kernel::KnResult<Value> {
    call(db, "mobileClearRatingsResolve", args.clone())
}
fn receive(db: &mut Connection, items: Value) -> kn_kernel::KnResult<Value> {
    call(
        db,
        "mobileClearDecisionsApply",
        json!({"decisions":items,"tz":TZ}),
    )
}
fn proof(db: &Connection) -> kn_kernel::KnResult<Value> {
    let p = crate::mobile_clear_plan::plans(db, None)?
        .pop()
        .ok_or_else(crate::mobile_clear_plan::changed)?;
    Ok(json!({"cardId":p.card,"clearId":p.clear,"count":1,"digest":p.proof()?,"choice":"discard"}))
}
#[test]
fn stale_token_and_branch_refused_then_discard_is_idempotent() -> Test {
    run(|db| {
        let mut f = seed(db)?;
        let old = choice(db, "discard")?;
        f["fact"]["eventId"] = json!("offline-2");
        put_fact(db, &f)?;
        assert!(decide(db, &old).is_err());
        let mut keep = choice(db, "keep")?;
        assert!(decide(db, &keep).is_err());
        assert!(setting(db, "clearRatingResolved:offline-1").is_none());
        keep["choice"] = json!("discard");
        decide(db, &keep)?;
        decide(db, &keep)?;
        assert_eq!(call(db, "mobileClearRatingsList", json!({}))?, json!([]));
        assert_eq!(
            call(db, "mobileClearDecisionsCollect", json!({}))?[0]["count"],
            2
        );
        keep["choice"] = json!("keep");
        assert!(decide(db, &keep).is_err());
        Ok(())
    })
}
#[test]
fn waiting_rechecked_when_facts_arrive() -> Test {
    run(|db| {
        let f = seed(db)?;
        let d = proof(db)?;
        db.execute(
            "DELETE FROM settings WHERE key='clearRatingPending:offline-1'",
            [],
        )?;
        assert_eq!(receive(db, json!([d, d]))?["deferred"], 1);
        put_fact(db, &f)?;
        assert_eq!(receive(db, json!([]))?["applied"], 1);
        assert_eq!(
            receive(db, json!([d]))?,
            json!({"applied":0,"disputed":0,"deferred":0})
        );
        assert!(crate::mobile_clear_plan::rows(db, "clearRatingWaiting:*")?.is_empty());
        Ok(())
    })
}
#[test]
fn opposite_choices_block_local_changes_and_rollback_retirement() -> Test {
    run(|db| {
        seed(db)?;
        let d = proof(db)?;
        let mut other = d.clone();
        other["choice"] = json!("keep");
        assert_eq!(receive(db, json!([d, other]))?["disputed"], 1);
        let args = choice(db, "discard")?;
        assert!(decide(db, &args).is_err());
        assert!(setting(db, "clearRatingPending:offline-1").is_some());
        assert!(setting(db, "clearRatingResolved:offline-1").is_none());
        assert!(!db
            .prepare("SELECT 1 FROM sync_op_stream WHERE event_id='offline-1'")?
            .exists([])?);
        Ok(())
    })
}
#[test]
fn malformed_batch_cannot_partially_settle() -> Test {
    run(|db| {
        seed(db)?;
        let d = proof(db)?;
        assert!(receive(db, json!([d,{"unexpected":1}])).is_err());
        assert!(setting(db, "clearRatingPending:offline-1").is_some());
        assert_eq!(receive(db, json!([d]))?["applied"], 1);
        Ok(())
    })
}
#[test]
fn same_millisecond_replays_by_chain_and_only_once() -> Test {
    run(|db| {
        let mut f = seed(db)?;
        f["fact"]["eventId"] = json!("offline-0");
        f["fact"]["seen"]["previous"] = json!("offline-1");
        put_fact(db, &f)?;
        assert_eq!(
            call(db, "mobileClearRatingsList", json!({}))?[0]["canKeep"],
            true
        );
        let keep = choice(db, "keep")?;
        decide(db, &keep)?;
        decide(db, &keep)?;
        let events:String=db.query_row("SELECT group_concat(event_id,',') FROM (SELECT event_id FROM hist.review_log ORDER BY rowid)",[],|r|r.get(0))?;
        assert_eq!(events, "offline-1,offline-0");
        Ok(())
    })
}

#[test]
fn same_packet_forks_both_wait_even_when_first_marker_matches() -> Test {
    run(|source| {
        save(source, "c1")?;
        clear(source, "c1", NOW)?;
        let marker = collect(source)?[0].clone();
        let mut rival = marker.clone();
        rival["clearId"] = json!("clear:11111111-2222-3333-4444-555555555555");
        run(|target| {
            save(target, "c1")?;
            let result = apply(target, json!([marker, rival]))?;
            assert_eq!(result, json!({"applied":0,"disputed":2,"deferred":0}));
            assert_eq!(collect(target)?, json!([]));
            Ok(())
        })
    })
}
