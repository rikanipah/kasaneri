//! 同步事件集合 SHA-256 摘要、256 桶增量对比与双端差异计算（与 PC event-index.ts 逐字节一致）。
use std::collections::{BTreeMap, BTreeSet};

use kn_kernel::{EventIndexBucket, EventIndexDiff, KnError, KnResult};
use sha2::{Digest, Sha256};

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// 计算去重排序后事件 ID 数组的 SHA-256（与 PC `eventIdsDigest` 逐字节一致）。
pub fn event_ids_digest(ids: &[String]) -> KnResult<String> {
    let unique: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    let ordered: Vec<&str> = unique.into_iter().collect();
    let json =
        serde_json::to_string(&ordered).map_err(|e| KnError::Serialization(e.to_string()))?;
    Ok(sha256_hex(json.as_bytes()))
}

fn bucket_key(id: &str) -> String {
    let hash = Sha256::digest(id.as_bytes());
    format!("{:02x}", hash[0])
}

/// 按 SHA-256 首字节划分为最多 256 个确定性分桶，用于十万级历史事件低带宽增量对账。
pub fn event_index_buckets(ids: &[String]) -> KnResult<Vec<EventIndexBucket>> {
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let unique: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    for id in unique {
        grouped
            .entry(bucket_key(id))
            .or_default()
            .push(id.to_string());
    }
    let mut out = Vec::with_capacity(grouped.len());
    for (bucket, items) in grouped {
        let digest = event_ids_digest(&items)?;
        out.push(EventIndexBucket {
            bucket,
            count: items.len(),
            digest,
        });
    }
    Ok(out)
}

/// 比较两端分桶摘要，返回存在差异的分桶键（空表示两端事件集完全一致）。
pub fn diff_bucket_keys(local: &[EventIndexBucket], remote: &[EventIndexBucket]) -> Vec<String> {
    let local_map: BTreeMap<&str, &str> = local
        .iter()
        .map(|b| (b.bucket.as_str(), b.digest.as_str()))
        .collect();
    let remote_map: BTreeMap<&str, &str> = remote
        .iter()
        .map(|b| (b.bucket.as_str(), b.digest.as_str()))
        .collect();
    let mut all_keys: BTreeSet<&str> = BTreeSet::new();
    all_keys.extend(local_map.keys().copied());
    all_keys.extend(remote_map.keys().copied());
    all_keys
        .into_iter()
        .filter(|k| local_map.get(k) != remote_map.get(k))
        .map(str::to_string)
        .collect()
}

/// 计算本地与远端事件 ID 双向差集与双侧摘要。
pub fn compute_event_diff(local_ids: &[String], remote_ids: &[String]) -> KnResult<EventIndexDiff> {
    let local_set: BTreeSet<&str> = local_ids.iter().map(String::as_str).collect();
    let remote_set: BTreeSet<&str> = remote_ids.iter().map(String::as_str).collect();
    let local_digest = event_ids_digest(local_ids)?;
    let remote_digest = event_ids_digest(remote_ids)?;
    let identical = local_digest == remote_digest;
    let missing_locally = if identical {
        Vec::new()
    } else {
        remote_set
            .difference(&local_set)
            .map(|s| (*s).to_string())
            .collect()
    };
    let missing_remotely = if identical {
        Vec::new()
    } else {
        local_set
            .difference(&remote_set)
            .map(|s| (*s).to_string())
            .collect()
    };
    Ok(EventIndexDiff {
        identical,
        local_digest,
        remote_digest,
        missing_locally,
        missing_remotely,
    })
}
