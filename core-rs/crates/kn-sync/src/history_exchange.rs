//! 归零收据按页建立摘要，双向差集仅传摘要和长度，返回原快照下标。
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const PAGE: usize = 64;
const BYTES: usize = 28_000;

fn invalid() -> KnError {
    KnError::InvalidInput("同步数据无效。".into())
}

/// 以发送端实际编码计费，比较时忽略对象字段次序，保留数组次序。
pub fn index_page(args: &Value) -> KnResult<Value> {
    let items = args["items"].as_array().ok_or_else(invalid)?;
    let more = args["more"].as_bool().ok_or_else(invalid)?;
    if items.len() > PAGE || (more && items.len() != PAGE) {
        return Err(invalid());
    }
    let mut keys = Vec::with_capacity(items.len());
    for item in items {
        let raw = item.as_str().ok_or_else(invalid)?;
        if raw.len() > BYTES - 2 {
            return Err(invalid());
        }
        let mut value: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
        value.sort_all_objects();
        let canonical = serde_json::to_vec(&value).map_err(|_| invalid())?;
        keys.push(json!([
            format!("{:x}", Sha256::digest(canonical)),
            raw.len()
        ]));
    }
    Ok(Value::Array(keys))
}

type Entry<'a> = (&'a str, usize);
fn entries(input: &Value) -> KnResult<Vec<Entry<'_>>> {
    input
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|item| {
            let key = item[0]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
                .ok_or_else(invalid)?;
            let len = item[1]
                .as_u64()
                .filter(|n| (1..=(BYTES - 2) as u64).contains(n))
                .ok_or_else(invalid)?;
            Ok((key, len as usize))
        })
        .collect()
}

fn batches(from: &[Entry<'_>], to: &[Entry<'_>], decisions: bool) -> Vec<Vec<usize>> {
    let mut seen: HashSet<_> = to.iter().map(|(key, _)| *key).collect();
    let mut result = Vec::new();
    let mut batch = Vec::new();
    let mut bytes = 2;
    for (index, &(key, size)) in from.iter().enumerate() {
        if !seen.insert(key) {
            continue;
        }
        if batch.len() == PAGE || (!batch.is_empty() && bytes + 1 + size > BYTES) {
            result.push(std::mem::take(&mut batch));
            bytes = 2;
        }
        bytes += size + usize::from(!batch.is_empty());
        batch.push(index);
    }
    // 空裁决批也会触发接收方核对本地待决记录。
    if !batch.is_empty() || decisions {
        result.push(batch);
    }
    result
}

pub fn plan(args: &Value) -> KnResult<Value> {
    let decisions = match args["kind"].as_str() {
        Some("markers") => false,
        Some("decisions") => true,
        _ => return Err(invalid()),
    };
    let own = entries(&args["own"])?;
    let remote = entries(&args["remote"])?;
    Ok(
        json!({"pull": batches(&remote, &own, decisions), "push": batches(&own, &remote, decisions)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipt_identity_and_order() -> KnResult<()> {
        let own = index_page(
            &json!({"items":[r#"{"a":1,"b":{"z":0,"x":2}}"#, "[1,2]", "[1,2]"],"more":false}),
        )?;
        let remote =
            index_page(&json!({"items":[r#"{"b":{"x":2,"z":0},"a":1}"#, "[2,1]"],"more":false}))?;
        assert_eq!(
            plan(&json!({"kind":"markers","own":own,"remote":remote}))?,
            json!({"pull":[[1]],"push":[[1]]})
        );
        assert_eq!(
            plan(&json!({"kind":"decisions","own":own,"remote":own}))?,
            json!({"pull":[[]],"push":[[]]})
        );
        Ok(())
    }

    #[test]
    fn page_and_utf8_limits() {
        assert_eq!(
            batches(&[("a", 13999), ("b", 13998)], &[], false),
            vec![vec![0, 1]]
        );
        assert_eq!(
            batches(&[("a", 13999), ("b", 13999)], &[], false),
            vec![vec![0], vec![1]]
        );
        assert!(index_page(&json!({"items":["1"],"more":true})).is_err());
        assert!(index_page(&json!({"items":vec!["1";65],"more":false})).is_err());
        assert!(
            index_page(&json!({"items":[format!("\"{}\"", "汉".repeat(9333))],"more":false}))
                .is_err()
        );
    }
}
