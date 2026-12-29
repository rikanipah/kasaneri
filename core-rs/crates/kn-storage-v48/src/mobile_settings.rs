//! 移动端学习设置与牌组覆盖设置的强校验读写。
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};

#[path = "mobile_profiles.rs"]
mod profiles;
#[path = "mobile_setting_versions.rs"]
pub(crate) mod versions;
pub(crate) use profiles::{apply_profiles, save_profiles};
pub(crate) use versions as version_helpers;

#[cfg(test)]
#[path = "mobile_profiles_tests.rs"]
mod profiles_tests;

fn invalid(msg: &str) -> KnError {
    KnError::InvalidInput(msg.to_owned())
}
pub(crate) fn invalid_msg(msg: &str) -> KnError {
    invalid(msg)
}

fn check_fsrs(s: &Value) -> KnResult<()> {
    if let Some(v) = s.get("fsrsVersion") {
        if v.as_str() != Some("FSRS-6") {
            return Err(invalid("仅支持 FSRS-6 模型"));
        }
    }
    if let Some(v) = s.get("fsrsWeights") {
        let ok = v.as_array().is_some_and(|items| {
            (items.is_empty() || items.len() == 21)
                && items.iter().all(|x| x.as_f64().is_some_and(f64::is_finite))
        });
        if !ok {
            return Err(invalid("fsrsWeights 必须是空数组或 21 个有限数值"));
        }
    }
    if let Some(v) = s.get("desiredRetention") {
        if !v
            .as_f64()
            .is_some_and(|x| x.is_finite() && (0.7..=0.99).contains(&x))
        {
            return Err(invalid("desiredRetention 必须在 0.7 到 0.99 之间"));
        }
    }
    Ok(())
}

fn check_int(s: &Value, key: &str, range: std::ops::RangeInclusive<i64>) -> KnResult<()> {
    if let Some(v) = s.get(key) {
        if !v.as_i64().is_some_and(|x| range.contains(&x)) {
            return Err(KnError::InvalidInput(format!("{key} 超出允许范围")));
        }
    }
    Ok(())
}

pub(super) fn save_settings(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let settings = write_settings(&tx, a)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "settings": settings}))
}

fn write_settings<'a>(tx: &Connection, a: &'a Value) -> KnResult<&'a Value> {
    let settings = a
        .get("settings")
        .filter(|v| v.is_object())
        .ok_or_else(|| invalid("settings 必须是对象"))?;
    check_fsrs(settings)?;
    for key in ["dayStartHour", "actualDayStartHour"] {
        check_int(settings, key, 0..=23)?;
    }
    check_int(settings, "trashRetentionDays", 7..=3650)?;
    check_int(settings, "prerequisiteReviewDays", 1..=36500)?;
    for (key, name) in [
        ("defaultTodoEnabled", "默认文件夹"),
        ("defaultReviewEnabled", "默认牌组"),
        ("defaultSystemEnabled", "默认体系"),
    ] {
        if settings.get(key).is_some_and(|v| v != true) {
            return Err(invalid(&format!("{name}固定启用，无法取消设立")));
        }
    }
    if a.get("defaultFolderTitle")
        .is_some_and(|v| !v.is_null() && !v.as_str().is_some_and(|s| s.trim().is_empty()))
        || settings
            .get("defaultFolderName")
            .is_some_and(|v| v != "默认" && v != "默认文件夹")
    {
        return Err(invalid("默认文件夹不能改名"));
    }
    versions::record(tx, settings, a["now"].as_i64().unwrap_or_else(now_millis))?;
    let written=tx.execute(
        "INSERT INTO settings(key,value) VALUES('studySettings',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [settings.to_string()],
    )
    .map_err(map_sql_err)?;
    if written != 1 {
        return Err(invalid("学习设置未保存"));
    }
    Ok(settings)
}

pub(super) fn save_deck_settings(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let id = deck_id(a)?;
    let now = a
        .get("now")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_millis);
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let clear = write_deck(
        &tx,
        id,
        a.get("overrides").unwrap_or(&Value::Null),
        now,
        false,
    )?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true, "id": id, "cleared": clear}))
}

fn deck_id(a: &Value) -> KnResult<&str> {
    a.get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| invalid("缺少容器 ID"))
}

fn write_deck(
    tx: &Connection,
    id: &str,
    overrides: &Value,
    now: i64,
    review_only: bool,
) -> KnResult<bool> {
    if !(overrides.is_null() || overrides.is_object()) {
        return Err(invalid("overrides 必须是对象或 null"));
    }
    let clear = overrides.is_null() || overrides.as_object().is_some_and(|o| o.is_empty());
    if !clear {
        check_fsrs(overrides)?;
        check_int(overrides, "prerequisiteReviewDays", 1..=36500)?;
    }
    let sql = if review_only {
        "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)"
    } else {
        "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL) OR EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND kind='folder' AND deleted_at IS NULL)"
    };
    let exists: bool = tx.query_row(sql, [id], |r| r.get(0)).map_err(map_sql_err)?;
    if !exists {
        return Err(invalid("目标容器不存在"));
    }
    if clear {
        let deleted = tx
            .execute("DELETE FROM deck_settings WHERE folder_id=?1", [id])
            .map_err(map_sql_err)?;
        // 首次同步前删除覆盖也要广播恢复继承。布局判定与桌面 hasAscendingPriorityLayout 一致。
        if deleted > 0 && id.starts_with("review-deck:") {
            let syncable: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table'
                     AND name='nodes' AND instr(sql,'CONSTRAINT nodes_priority_v48')>0)
                     AND EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)",
                    [id],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            if syncable {
                let written = tx
                    .execute(
                        "INSERT INTO settings(key,value) VALUES(?1,'true')
                         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        [format!("deckSyncReset:{id}")],
                    )
                    .map_err(map_sql_err)?;
                if written != 1 {
                    return Err(KnError::Storage("无法登记牌组恢复继承".into()));
                }
            }
        }
    } else {
        tx.execute(
            "INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?1,?2,?3) ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides, updated_at=excluded.updated_at",
            params![id, overrides.to_string(), now],
        )
        .map_err(map_sql_err)?;
    }
    Ok(clear)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::LibraryConn;
    use crate::mobile::call;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    fn temp_dir() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("kn-mobile-settings-{}", uuid::Uuid::new_v4()))
    }

    fn assert_invalid(res: KnResult<Value>, needle: &str) {
        assert!(
            matches!(&res, Err(KnError::InvalidInput(m)) if m.contains(needle)),
            "unexpected: {res:?}"
        );
    }

    fn scalar<T: rusqlite::types::FromSql>(db: &Connection, sql: &str) -> KnResult<T> {
        db.query_row(sql, [], |r| r.get(0)).map_err(map_sql_err)
    }

    fn save(db: &mut Connection, settings: Value) -> KnResult<Value> {
        call(db, "mobileSettingsSave", json!({"settings": settings}))
    }

    fn save_deck(db: &mut Connection, id: &str, overrides: Value) -> KnResult<Value> {
        call(
            db,
            "mobileDeckSettingsSave",
            json!({"id": id, "overrides": overrides}),
        )
    }

    #[test]
    fn saves_global_settings_and_refreshes_revision() -> TestResult {
        let dir = temp_dir();
        let mut lib = LibraryConn::open(&dir, true)?;
        let rev_sql = "SELECT revision FROM archive_revision WHERE id=1";
        let before: String = scalar(&lib.conn, rev_sql)?;
        let settings = json!({"fsrsVersion": "FSRS-6", "fsrsWeights": [], "desiredRetention": 0.9,
            "dayStartHour": 4, "actualDayStartHour": 2, "trashRetentionDays": 30,
            "prerequisiteReviewDays": 3, "defaultTodoEnabled": true});
        let saved = save(&mut lib.conn, settings.clone())?;
        assert_eq!(saved["ok"], json!(true));
        assert_eq!(saved["settings"], settings);
        assert_ne!(scalar::<String>(&lib.conn, rev_sql)?, before);
        drop(lib);
        let mut lib = LibraryConn::open(&dir, false)?;
        let boot = call(&mut lib.conn, "mobileBootstrap", json!({}))?;
        assert_eq!(boot["settings"], settings);
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn rejects_default_folder_rename() -> TestResult {
        let dir = temp_dir();
        let mut lib = LibraryConn::open(&dir, true)?;
        let sql = "SELECT title FROM nodes WHERE id='folder:unfiled'";
        let original: String = scalar(&lib.conn, sql)?;
        assert_invalid(
            call(
                &mut lib.conn,
                "mobileSettingsSave",
                json!({"settings":{},"defaultFolderTitle":"改名"}),
            ),
            "不能改名",
        );
        assert_invalid(
            save(&mut lib.conn, json!({"defaultFolderName":"改名"})),
            "不能改名",
        );
        call(
            &mut lib.conn,
            "mobileSettingsSave",
            json!({"settings":{},"defaultFolderTitle":"   "}),
        )?;
        assert_eq!(original, scalar::<String>(&lib.conn, sql)?);
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn rejects_invalid_settings_without_writing() -> TestResult {
        let dir = temp_dir();
        let mut lib = LibraryConn::open(&dir, true)?;
        let original = json!({"fsrsVersion": "FSRS-6", "desiredRetention": 0.9, "dayStartHour": 4});
        save(&mut lib.conn, original.clone())?;
        let rev_sql = "SELECT revision FROM archive_revision WHERE id=1";
        let rev_before: String = scalar(&lib.conn, rev_sql)?;
        let bad = [
            (json!({"fsrsVersion": "FSRS-7"}), "仅支持 FSRS-6 模型"),
            (json!({"fsrsWeights": vec![0.5; 19]}), "fsrsWeights"),
            (json!({"dayStartHour": 24}), "dayStartHour"),
            (json!({"desiredRetention": 0.5}), "desiredRetention"),
            (json!({"actualDayStartHour": -1}), "actualDayStartHour"),
            (json!({"trashRetentionDays": 6}), "trashRetentionDays"),
            (
                json!({"prerequisiteReviewDays": 0}),
                "prerequisiteReviewDays",
            ),
        ];
        for (settings, needle) in bad {
            assert_invalid(save(&mut lib.conn, settings), needle);
        }
        assert_invalid(save(&mut lib.conn, json!([])), "settings");
        let boot = call(&mut lib.conn, "mobileBootstrap", json!({}))?;
        assert_eq!(boot["settings"], original);
        assert_eq!(scalar::<String>(&lib.conn, rev_sql)?, rev_before);
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn rejects_disabling_non_empty_defaults() -> TestResult {
        let dir = temp_dir();
        let mut lib = LibraryConn::open(&dir, true)?;
        lib.conn.execute_batch(
            "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) VALUES('todo-1','folder:unfiled','topic','待办',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','folder:unfiled');
             INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) VALUES('cloze-1','folder:unfiled','cloze','填空',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','folder:unfiled');
             INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,updated_at,review_deck_id) VALUES('cloze-1','fsrs','FSRS-6','new',1,'review-deck:default');
             INSERT INTO system_folders(id,parent_id,title,position,created_at,updated_at) VALUES('sys-1','system-folder:default','子体系',1,1,1);",
        )?;
        assert_invalid(
            save(&mut lib.conn, json!({"defaultTodoEnabled": false})),
            "默认文件夹固定启用，无法取消设立",
        );
        assert_invalid(
            save(&mut lib.conn, json!({"defaultReviewEnabled": false})),
            "默认牌组固定启用，无法取消设立",
        );
        assert_invalid(
            save(&mut lib.conn, json!({"defaultSystemEnabled": false})),
            "默认体系固定启用，无法取消设立",
        );
        lib.conn.execute_batch(
            "DELETE FROM review_cards WHERE node_id='cloze-1';
             DELETE FROM nodes WHERE id IN ('todo-1','cloze-1');
             DELETE FROM system_folders WHERE id='sys-1';",
        )?;
        for key in [
            "defaultTodoEnabled",
            "defaultReviewEnabled",
            "defaultSystemEnabled",
        ] {
            assert_invalid(save(&mut lib.conn, json!({(key):false})), "固定启用");
        }
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn saves_and_clears_deck_settings() -> TestResult {
        let dir = temp_dir();
        let mut lib = LibraryConn::open(&dir, true)?;
        let overrides = json!({"fsrsVersion": "FSRS-6", "fsrsWeights": vec![0.5; 21],
            "desiredRetention": 0.85, "prerequisiteReviewDays": 5});
        let saved = call(
            &mut lib.conn,
            "mobileDeckSettingsSave",
            json!({
            "id": "review-deck:default", "overrides": overrides.clone(), "now": 1_700_000_000_000_i64}),
        )?;
        assert_eq!(
            saved,
            json!({"ok": true, "id": "review-deck:default", "cleared": false})
        );
        let (raw, updated): (String, i64) = lib.conn.query_row(
            "SELECT overrides, updated_at FROM deck_settings WHERE folder_id='review-deck:default'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(raw, overrides.to_string());
        assert_eq!(updated, 1_700_000_000_000_i64);
        drop(lib);
        let mut lib = LibraryConn::open(&dir, false)?;
        let boot = call(&mut lib.conn, "mobileBootstrap", json!({}))?;
        assert_eq!(boot["deckSettings"]["review-deck:default"], overrides);
        let cleared = save_deck(&mut lib.conn, "review-deck:default", Value::Null)?;
        assert_eq!(
            cleared,
            json!({"ok": true, "id": "review-deck:default", "cleared": true})
        );
        let count_sql = "SELECT count(*) FROM deck_settings WHERE folder_id='review-deck:default'";
        assert_eq!(scalar::<i64>(&lib.conn, count_sql)?, 0);
        save_deck(
            &mut lib.conn,
            "folder:unfiled",
            json!({"desiredRetention": 0.8}),
        )?;
        let cleared = save_deck(&mut lib.conn, "folder:unfiled", json!({}))?;
        assert_eq!(cleared["cleared"], json!(true));
        assert_eq!(
            scalar::<i64>(
                &lib.conn,
                "SELECT count(*) FROM deck_settings WHERE folder_id='folder:unfiled'"
            )?,
            0
        );
        assert_invalid(
            save_deck(&mut lib.conn, "missing", json!({"desiredRetention": 0.8})),
            "目标容器不存在",
        );
        assert_invalid(
            save_deck(
                &mut lib.conn,
                "review-deck:default",
                json!({"fsrsVersion": "FSRS-7"}),
            ),
            "仅支持 FSRS-6 模型",
        );
        assert_invalid(
            save_deck(
                &mut lib.conn,
                "review-deck:default",
                json!({"fsrsWeights": [0.5, 0.5]}),
            ),
            "fsrsWeights",
        );
        assert_eq!(scalar::<i64>(&lib.conn, count_sql)?, 0);
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
