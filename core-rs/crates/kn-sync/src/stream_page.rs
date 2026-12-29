//! 双端仅传事件页元数据，在应用、推送或推进游标之前完成检查。
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};

fn invalid() -> KnError {
    KnError::InvalidInput("同步数据无效。".into())
}

fn cursor_error() -> KnError {
    KnError::InvalidInput("同步游标异常。".into())
}

fn sequence(value: &Value) -> KnResult<u64> {
    value
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(cursor_error)
}

pub fn page(args: &Value) -> KnResult<Value> {
    let expected = args["expected"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(invalid)?;
    let changed = match &args["indexId"] {
        Value::Null => false,
        Value::String(index) => !index.trim().is_empty() && index.trim() != expected,
        _ => return Err(invalid()),
    };
    if changed || !matches!(args["reset"], Value::Null | Value::Bool(false)) {
        return Err(cursor_error());
    }
    let more = match args["more"] {
        Value::Null => false,
        Value::Bool(flag) => flag,
        _ => return Err(invalid()),
    };
    let cursor = sequence(&args["cursor"])?;
    let count = sequence(&args["count"])?;
    let next = if args["nextSeq"].is_null() {
        cursor
    } else {
        sequence(&args["nextSeq"])?
    };
    if next < cursor || (next == cursor && (more || count != 0)) {
        return Err(cursor_error());
    }
    // 被过滤的事件可留下空页，仍须提交已扫描位置。
    Ok(json!({"next":next,"advance":next>cursor,"more":more}))
}

pub fn acknowledgement(args: &Value) -> KnResult<Value> {
    match args["ok"] {
        Value::Bool(true) => Ok(json!(true)),
        Value::Null if sequence(&args["applied"]).is_ok() => Ok(json!(true)),
        Value::Bool(false) if args["error"] == "clock-skew" => Ok(json!(false)),
        _ => Err(invalid()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unstable_pages_before_use() {
        for patch in [
            json!({"reset":true}),
            json!({"indexId":"changed"}),
            json!({"nextSeq":3}),
            json!({"nextSeq":"5"}),
            json!({"nextSeq":9007199254740992u64}),
            json!({"nextSeq":4}),
            json!({"count":0,"nextSeq":4,"more":true}),
            json!({"more":"true"}),
        ] {
            let mut input = json!({"expected":"idx","cursor":4,"count":1,"nextSeq":5});
            for (key, value) in patch.as_object().into_iter().flatten() {
                input[key] = value.clone();
            }
            assert!(page(&input).is_err(), "{input}");
        }
    }

    #[test]
    fn filtered_and_terminal_pages_are_distinct() -> KnResult<()> {
        assert_eq!(
            page(&json!({"expected":"idx","cursor":4,"count":0,"nextSeq":7,"more":true}))?,
            json!({"next":7,"advance":true,"more":true})
        );
        assert_eq!(
            page(&json!({"expected":"idx","cursor":7,"count":0}))?,
            json!({"next":7,"advance":false,"more":false})
        );
        Ok(())
    }

    #[test]
    fn supports_legacy_ack_but_never_counts_a_rejection() -> KnResult<()> {
        assert_eq!(acknowledgement(&json!({"applied":0}))?, true);
        assert_eq!(acknowledgement(&json!({"ok":true}))?, true);
        assert_eq!(
            acknowledgement(&json!({"ok":false,"error":"clock-skew"}))?,
            false
        );
        for bad in [
            json!({}),
            json!({"ok":false,"applied":1}),
            json!({"applied":-1}),
            json!({"applied":"1"}),
        ] {
            assert!(acknowledgement(&bad).is_err());
        }
        Ok(())
    }
}
