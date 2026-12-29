//! 挂载库全局设置与复习牌组覆盖的原子批写。
use super::{deck_id, invalid, write_deck, write_settings};
use crate::connection::{map_sql_err, now_millis};
use kn_kernel::KnResult;
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(crate) fn save_profiles(db: &mut Connection, a: &Value) -> KnResult<Value> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    super::apply_profiles(&tx, a)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(json!({"ok": true}))
}

/// 调用方持有事务，失败时须回滚整个事务。
pub(crate) fn apply_profiles(db: &Connection, a: &Value) -> KnResult<()> {
    let decks = match a.get("decks") {
        None => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        _ => return Err(invalid("decks 必须是数组")),
    };
    if a.get("settings").is_some() {
        write_settings(db, a)?;
    } else if decks.is_empty() {
        return Err(invalid("至少需要全局设置或一个复习牌组"));
    }
    let now = match a.get("now") {
        Some(v) => v.as_i64().ok_or_else(|| invalid("now 必须是毫秒整数"))?,
        None => now_millis(),
    };
    let mut seen = HashSet::with_capacity(decks.len());
    for deck in decks {
        let id = deck_id(deck)?;
        if !seen.insert(id) {
            return Err(invalid("复习牌组 ID 重复"));
        }
        let overrides = deck
            .get("overrides")
            .ok_or_else(|| invalid("缺少 overrides"))?;
        write_deck(db, id, overrides, now, true)?;
    }
    Ok(())
}
