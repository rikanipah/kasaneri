//! 牌组设置同步单测：令牌字节兼容、挂载库导出/接收/列表/裁决与祖先上限。
use super::rules::{settings_hash, Snap};
use crate::connection::LibraryConn;
use crate::mobile::call;
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::error::Error;

type Test<T = ()> = Result<T, Box<dyn Error>>;

struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture(test: impl FnOnce(&mut LibraryConn) -> Test) -> Test {
    let dir = std::env::temp_dir().join(format!("kn-deck-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir)?;
    let temp = Temp(dir);
    let mut lib = LibraryConn::open(&temp.0, true)?;
    test(&mut lib)
}

fn snap(key: &str, value: Value, at: i64, dev: &str, ancestors: Vec<String>) -> Value {
    json!({"key":key,"value":value,"updatedAt":at,"deviceId":dev,
        "valueHash":settings_hash(&value),"ancestors":ancestors})
}

fn local(db: &mut rusqlite::Connection, deck: &str, value: &Value, at: i64) -> Test {
    db.execute(
        "INSERT OR REPLACE INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,?2,?3)",
        rusqlite::params![deck, value.to_string(), at],
    )?;
    Ok(())
}

fn deck_setting(db: &rusqlite::Connection, deck: &str) -> Test<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(db
        .query_row(
            "SELECT overrides FROM deck_settings WHERE folder_id=?1",
            [deck],
            |r| r.get(0),
        )
        .optional()?)
}

fn receive(db: &mut rusqlite::Connection, items: Value, peer: &str, dev: &str) -> KnResult<Value> {
    call(
        db,
        "mobileDeckSyncReceive",
        json!({"snapshots":items,"peer":peer,"deviceId":dev}),
    )
}

#[test]
fn single_and_multi_candidate_tokens_match_desktop_format() -> Test {
    fixture(|lib| {
        let db = &mut lib.conn;
        let deck = "review-deck:default";
        local(db, deck, &json!({"newPerDay":11}), 1)?;
        let b = snap(
            "deckOverrides:review-deck:default",
            json!({"desiredRetention":0.82}),
            1000,
            "B",
            vec![],
        );
        let c = snap(
            "deckOverrides:review-deck:default",
            json!({"desiredRetention":0.86}),
            2000,
            "C",
            vec![],
        );
        let first = receive(db, json!([b]), "平板B", "A")?;
        assert_eq!(first["conflicts"].as_array().map(Vec::len), Some(1));
        let list = call(db, "mobileDeckSyncConflicts", json!({}))?;
        let items = list.as_array().ok_or("缺少列表")?;
        assert_eq!(items.len(), 1);
        let local = items[0]["local"].clone();
        let local_snap = Snap {
            key: local["key"].as_str().unwrap_or("").to_owned(),
            value: local["value"].clone(),
            updated_at: local["updatedAt"].as_i64().unwrap_or(0),
            device_id: local["deviceId"].as_str().unwrap_or("").to_owned(),
            value_hash: local["valueHash"].as_str().unwrap_or("").to_owned(),
            ancestors: vec![],
        };
        let b_snap = super::rules::checked(&b)?;
        let single = format!(
            "deckChoice:{}",
            settings_hash(&json!([
                local["key"],
                local_snap.version(),
                b_snap.version()
            ]))
        );
        assert_eq!(items[0]["key"], json!(single));
        assert_eq!(items[0]["deckTitle"], json!("默认牌组"));

        let second = receive(db, json!([c]), "手机C", "A")?;
        assert_eq!(second["conflicts"].as_array().map(Vec::len), Some(1));
        let list = call(db, "mobileDeckSyncConflicts", json!({}))?;
        let items = list.as_array().ok_or("缺少列表")?;
        assert_eq!(items.len(), 2);
        let c_snap = super::rules::checked(&c)?;
        let mut ids = vec![b_snap.version(), c_snap.version()];
        ids.sort();
        let multi_c = format!(
            "deckChoice:{}",
            settings_hash(&json!([
                local["key"],
                local_snap.version(),
                ids,
                c_snap.version()
            ]))
        );
        assert_eq!(items[1]["key"], json!(multi_c));
        assert_eq!(second["conflicts"][0]["key"], json!(multi_c));
        Ok(())
    })
}

#[test]
fn export_receive_conflict_resolve_round_trip() -> Test {
    fixture(|lib| {
        let db = &mut lib.conn;
        let deck = "review-deck:default";
        local(db, deck, &json!({"newPerDay":11}), 1)?;
        let batch = call(db, "mobileDeckSyncExport", json!({"deviceId":"A"}))?;
        let items = batch.as_array().ok_or("缺少快照")?;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["value"], json!({"newPerDay":11}));
        // 首次导出后再次导出保持幂等且不重复写元数据
        let again = call(db, "mobileDeckSyncExport", json!({"deviceId":"A"}))?;
        assert_eq!(again, batch);
        let b = snap(
            "deckOverrides:review-deck:default",
            json!({"desiredRetention":0.82}),
            1000,
            "B",
            vec![],
        );
        let received = receive(db, json!([b]), "平板B", "A")?;
        let conflicts = received["conflicts"].as_array().ok_or("缺少冲突")?;
        assert_eq!(conflicts.len(), 1);
        let key = conflicts[0]["key"].as_str().ok_or("缺少令牌")?;
        let resolved = call(
            db,
            "mobileDeckSyncResolveConflict",
            json!({"key":key,"choice":"remote","now":5000,"deviceId":"A"}),
        )?;
        assert_eq!(resolved["value"], json!({"desiredRetention":0.82}));
        assert_eq!(resolved["deviceId"], json!("A"));
        assert_eq!(
            deck_setting(db, deck)?,
            Some(json!({"desiredRetention":0.82}).to_string())
        );
        assert_eq!(call(db, "mobileDeckSyncConflicts", json!({}))?, json!([]));
        // 已收纳的候选再次到达保持幂等
        let again = receive(db, json!([b]), "平板B", "A")?;
        assert_eq!(again["conflicts"], json!([]));
        assert_eq!(again["applied"], json!([]));
        assert_eq!(again["skipped"], json!(1));
        Ok(())
    })
}

#[test]
fn receive_rejects_bad_batches_and_legacy_fields() -> Test {
    fixture(|lib| {
        let db = &mut lib.conn;
        let deck = "review-deck:default";
        local(db, deck, &json!({"newPerDay":11}), 1)?;
        let item = snap(
            "deckOverrides:review-deck:default",
            json!({"desiredRetention":0.82}),
            1000,
            "B",
            vec![],
        );
        assert!(receive(db, json!([item.clone(), item.clone()]), "", "A").is_err());
        let unknown = snap(
            "deckOverrides:review-deck:default",
            json!({"unexpected":true}),
            1000,
            "B",
            vec![],
        );
        let legacy = snap(
            "deckOverrides:review-deck:default",
            json!({"desiredRetention":0.82,"masteryReps":9}),
            1000,
            "B",
            vec![],
        );
        let out = receive(db, json!([unknown, legacy, {"key":"theme"}]), "", "A")?;
        assert_eq!(out["rejected"], json!(3));
        assert_eq!(
            deck_setting(db, deck)?,
            Some(json!({"newPerDay":11}).to_string())
        );
        // 仅废弃键的旧行不导出
        db.execute("DELETE FROM deck_settings WHERE folder_id=?1", [deck])?;
        db.execute(
            "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,?2,1)",
            rusqlite::params![deck, json!({"masteryReps":9}).to_string()],
        )?;
        assert_eq!(
            call(db, "mobileDeckSyncExport", json!({"deviceId":"A"}))?,
            json!([])
        );
        // 取消覆盖后无本地行，仅重置标记也导出空值恢复继承
        db.execute("DELETE FROM deck_settings WHERE folder_id=?1", [deck])?;
        db.execute(
            "INSERT INTO settings(key,value) VALUES('deckSyncReset:review-deck:default','true')",
            [],
        )?;
        let reset = call(db, "mobileDeckSyncExport", json!({"deviceId":"A"}))?;
        assert_eq!(reset[0]["value"], json!(null));
        Ok(())
    })
}

#[test]
fn resolve_rejects_stale_token_and_too_many_branches() -> Test {
    fixture(|lib| {
        let db = &mut lib.conn;
        let deck = "review-deck:default";
        local(db, deck, &json!({"newPerDay":11}), 1)?;
        let b = snap(
            "deckOverrides:review-deck:default",
            json!({"newPerDay":12}),
            1000,
            "B",
            vec![],
        );
        let c = snap(
            "deckOverrides:review-deck:default",
            json!({"newPerDay":13}),
            2000,
            "C",
            vec![],
        );
        let first = receive(db, json!([b]), "B", "A")?;
        let stale = first["conflicts"][0]["key"]
            .as_str()
            .ok_or("缺少令牌")?
            .to_owned();
        receive(db, json!([c]), "C", "A")?;
        for choice in ["remote", "local"] {
            let err = call(
                db,
                "mobileDeckSyncResolveConflict",
                json!({"key":stale,"choice":choice,"now":5000,"deviceId":"A"}),
            )
            .err()
            .ok_or("过期令牌应拒绝")?;
            assert!(err.to_string().contains("设置冲突不存在或已解决"));
        }
        // 本机加 32 个候选共 33 个必需版本必须拒绝且不改动数据
        db.execute(
            "INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at)
             VALUES('review-deck:over',NULL,'超限',1,1,1)",
            [],
        )?;
        local(db, "review-deck:over", &json!({"newPerDay":12}), 1)?;
        for i in 0..32 {
            let item = snap(
                "deckOverrides:review-deck:over",
                json!({"newPerDay":100 + i}),
                1000 + i,
                &format!("P{i}"),
                vec![],
            );
            let out = receive(db, json!([item]), "P", "A")?;
            assert_eq!(out["conflicts"].as_array().map(Vec::len), Some(1));
        }
        let list = call(db, "mobileDeckSyncConflicts", json!({}))?;
        let over = list
            .as_array()
            .ok_or("缺少列表")?
            .iter()
            .find(|item| item["local"]["key"] == json!("deckOverrides:review-deck:over"))
            .ok_or("缺少超限冲突")?
            .clone();
        let err = call(
            db,
            "mobileDeckSyncResolveConflict",
            json!({"key":over["key"],"choice":"remote","now":9000,"deviceId":"A"}),
        )
        .err()
        .ok_or("超限应拒绝")?;
        assert!(err.to_string().contains("分支过多"));
        assert_eq!(
            deck_setting(db, "review-deck:over")?,
            Some(json!({"newPerDay":12}).to_string())
        );
        Ok(())
    })
}

fn version_of(s: &Value) -> String {
    settings_hash(&json!([
        s["key"],
        s["deviceId"],
        s["updatedAt"],
        s["valueHash"]
    ]))
}

#[test]
fn resolve_truncates_old_ancestors_and_fits_exactly_32_versions() -> Test {
    fixture(|lib| {
        let db = &mut lib.conn;
        let deck = "review-deck:default";
        let history: Vec<String> = (1..=32).map(|i| format!("{i:064x}")).collect();
        let value = json!({"newPerDay":11});
        let meta = json!({"key":"deckOverrides:review-deck:default","value":value,
            "updatedAt":1,"deviceId":"A","valueHash":settings_hash(&value),"ancestors":history});
        db.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('deckSyncMeta:review-deck:default',?1)",
            [meta.to_string()],
        )?;
        local(db, deck, &value, 1)?;
        let b = snap(
            "deckOverrides:review-deck:default",
            json!({"desiredRetention":0.82}),
            1000,
            "B",
            vec![],
        );
        let received = receive(db, json!([b]), "平板B", "A")?;
        let key = received["conflicts"][0]["key"]
            .as_str()
            .ok_or("缺少令牌")?
            .to_owned();
        let list = call(db, "mobileDeckSyncConflicts", json!({}))?;
        let item = &list[0];
        assert_eq!(
            item["local"]["ancestors"].as_array().map(Vec::len),
            Some(32)
        );
        assert_eq!(item["key"], json!(key));
        let resolved = call(
            db,
            "mobileDeckSyncResolveConflict",
            json!({"key":key,"choice":"remote","now":5_000_000_000_000_i64,"deviceId":"A"}),
        )?;
        let ancestors: Vec<String> = resolved["ancestors"]
            .as_array()
            .ok_or("缺少祖先")?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        assert_eq!(ancestors.len(), 32);
        assert_eq!(
            &ancestors[..2],
            &[
                version_of(&item["local"]),
                version_of(&received["conflicts"][0]["remote"])
            ]
        );
        assert_eq!(&ancestors[2..], &history[..30]);

        // 本机加 31 个候选共 32 个必需版本可一次收纳
        db.execute(
            "INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at)
             VALUES('review-deck:fit',NULL,'可收纳',1,1,1)",
            [],
        )?;
        local(db, "review-deck:fit", &json!({"newPerDay":11}), 1)?;
        let mut fit = Vec::new();
        for i in 0..31 {
            let item = snap(
                "deckOverrides:review-deck:fit",
                json!({"newPerDay":100 + i}),
                1000 + i,
                &format!("P{i}"),
                vec![],
            );
            assert_eq!(
                receive(db, json!([item.clone()]), "P", "A")?["conflicts"]
                    .as_array()
                    .map(Vec::len),
                Some(1)
            );
            fit.push(item);
        }
        let list = call(db, "mobileDeckSyncConflicts", json!({}))?;
        let target = list
            .as_array()
            .ok_or("缺少列表")?
            .iter()
            .find(|item| {
                item["local"]["key"] == json!("deckOverrides:review-deck:fit")
                    && item["remote"]["value"]["newPerDay"] == json!(105)
            })
            .ok_or("缺少目标候选")?
            .clone();
        let resolved = call(
            db,
            "mobileDeckSyncResolveConflict",
            json!({"key":target["key"],"choice":"remote","now":6_000_000_000_000_i64,"deviceId":"A"}),
        )?;
        assert_eq!(resolved["value"], json!({"newPerDay":105}));
        let mut ancestors: Vec<String> = resolved["ancestors"]
            .as_array()
            .ok_or("缺少祖先")?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        assert_eq!(ancestors.len(), 32);
        let mut expected = vec![version_of(&target["local"])];
        expected.extend(fit.iter().map(version_of));
        ancestors.sort();
        expected.sort();
        assert_eq!(ancestors, expected);
        Ok(())
    })
}

#[test]
fn assert_compatible_weights_rejects_cycle_and_incompatible_model() -> Test {
    let decks = vec![
        super::rules::DeckRow {
            id: "review-deck:a".into(),
            parent_id: Some("review-deck:b".into()),
            title: None,
            overrides: Some(json!({"fsrsWeights": vec![0.5; 21]}).to_string()),
        },
        super::rules::DeckRow {
            id: "review-deck:b".into(),
            parent_id: Some("review-deck:a".into()),
            title: None,
            overrides: None,
        },
    ];
    let err = super::token::assert_compatible_weights(&decks, "FSRS-6")
        .err()
        .ok_or("缺少错误")?;
    assert!(err.to_string().contains("牌组目录包含循环"));
    let bad = vec![super::rules::DeckRow {
        id: "review-deck:a".into(),
        parent_id: None,
        title: None,
        overrides: Some(json!({"fsrsVersion":"FSRS-7","fsrsWeights": vec![0.5; 21]}).to_string()),
    }];
    let err = super::token::assert_compatible_weights(&bad, "FSRS-6")
        .err()
        .ok_or("缺少错误")?;
    assert!(err.to_string().contains("FSRS 参数无效"));
    Ok(())
}
