//! 实际日与日记身份的映射和建卡一起提交，复用桌面资料库的 diaryDay 键。
use crate::card_ops::{card_create, diary_target, new_card_id};
use crate::connection::map_sql_err;
use crate::mobile::detail;
use crate::mobile_trash::attached_folder;
use crate::mobile_zone::arg_now;
use kn_domain::study_day::{day_label, TzSpec};
use kn_kernel::{CardCreateRequest, KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

pub(super) fn open(db: &mut Connection, args: &Value) -> KnResult<Value> {
    let now = arg_now(args);
    let tz = args["tz"].as_str().map(|s| TzSpec::Iana(s.into()));
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let hour: u32 = tx.query_row("SELECT coalesce(json_extract(value,'$.actualDayStartHour'),0) FROM settings WHERE key='studySettings'",[],|r|r.get(0)).optional().map_err(map_sql_err)?.unwrap_or(0);
    let title = day_label(now, hour, tz.as_ref())?;
    let key = format!("diaryDay:{title}");
    let target: Option<String> = tx.query_row("SELECT n.id FROM settings s JOIN nodes n ON n.id=json_extract(s.value,'$') WHERE s.key=?1 AND n.deleted_at IS NULL AND n.kind<>'folder'",[&key],|r|r.get(0)).optional().map_err(map_sql_err)?;
    let (id, created, folder_created) = if let Some(id) = diary_target(target.as_deref()) {
        (id.to_owned(), false, false)
    } else {
        let existing:bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM nodes WHERE parent_id='folder:unfiled' AND title='日记' AND kind='folder' AND deleted_at IS NULL)",[],|r|r.get(0)).map_err(map_sql_err)?;
        let folder = attached_folder(&tx, "日记", now)?;
        let id = new_card_id(true);
        let req:CardCreateRequest = serde_json::from_value(json!({"id":id,"kind":"topic","title":title,"parentId":folder,"folderId":folder,"nowMs":now})).map_err(|e|KnError::Serialization(e.to_string()))?;
        card_create(&tx, &req)?;
        tx.execute("INSERT INTO settings(key,value) VALUES(?1,json_quote(?2)) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,id]).map_err(map_sql_err)?;
        (id, true, !existing)
    };
    let card = detail(&tx, &id)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(
        json!({"card":card,"created":created,"folderId":card["folderId"],"folderCreated":folder_created}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::LibraryConn;
    use crate::mobile::call;
    #[test]
    fn diary_uses_actual_day_and_reopens_by_identity() -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("kn-diary-{}", uuid::Uuid::new_v4()));
        let mut lib = LibraryConn::open(&dir, true)?;
        let db = &mut lib.conn;
        call(
            db,
            "mobileSettingsSave",
            json!({"settings":{"actualDayStartHour":2,"dayStartHour":4}}),
        )?;
        let args = json!({"now":1704074399000_i64,"tz":"UTC"});
        let first = call(db, "mobileOpenDiary", args.clone())?;
        assert_eq!(first["card"]["title"], "2023-12-31");
        assert_eq!(first["folderCreated"], true);
        let id = first["card"]["id"].as_str().ok_or("missing diary")?;
        assert!(diary_target(Some(id)).is_some());
        db.execute("UPDATE nodes SET title='改名' WHERE id=?1", [id])?;
        drop(lib);
        let mut lib = LibraryConn::open(&dir, false)?;
        let db = &mut lib.conn;
        let reopened = call(db, "mobileOpenDiary", args.clone())?;
        assert_eq!(reopened["created"], false);
        assert_eq!(reopened["card"]["id"], id);
        let next = call(
            db,
            "mobileOpenDiary",
            json!({"now":1704074400000_i64,"tz":"UTC"}),
        )?;
        assert_eq!(next["card"]["title"], "2024-01-01");
        assert_eq!(next["folderId"], first["folderId"]);
        assert_ne!(next["card"]["id"], id);
        call(
            db,
            "mobileTrash",
            json!({"action":"trashMove","value":json!({"id":id}).to_string()}),
        )?;
        assert_ne!(call(db, "mobileOpenDiary", args)?["card"]["id"], id);
        assert!(crate::invariants::assert_all_db_invariants(db)?.ok);
        drop(lib);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
