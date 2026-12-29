//! 同步差距计数（对齐 09 §9.3 待发送计数按数据去重）：纯函数，无 IO、无 unsafe。
//! 设备明细按设备去重，资料库总数取各设备缺项并集；差异仅在双方索引代次相同且非空时比较。

use std::collections::{BTreeSet, HashSet};

use serde::{Deserialize, Serialize};

/// 单台设备尚缺的项目列表。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGap {
    pub device_id: String,
    pub items: Vec<String>,
}

/// 单台设备去重后的缺项数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGapCount {
    pub device_id: String,
    pub count: usize,
}

/// 多设备缺项汇总：并集总数、逐设备明细、未同步完成设备数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapCounts {
    pub total_union: usize,
    pub device_counts: Vec<DeviceGapCount>,
    pub unfinished_devices: usize,
}

/// 同一索引代次下双方的缺项差异。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapDiff {
    pub comparable: bool,
    pub missing_locally: Vec<String>,
    pub missing_remotely: Vec<String>,
}

/// 按设备去重（重复出现的同一设备合并缺项），总数取并集，同项跨设备只计一次。
pub fn summarize_gap_counts(devices: &[DeviceGap]) -> GapCounts {
    let mut order: Vec<String> = Vec::new();
    let mut per_device: Vec<HashSet<String>> = Vec::new();
    let mut union: HashSet<String> = HashSet::new();
    for gap in devices {
        let slot = match order.iter().position(|id| id == &gap.device_id) {
            Some(index) => index,
            None => {
                order.push(gap.device_id.clone());
                per_device.push(HashSet::new());
                per_device.len() - 1
            }
        };
        for item in &gap.items {
            per_device[slot].insert(item.clone());
            union.insert(item.clone());
        }
    }
    let mut unfinished_devices = 0usize;
    let mut device_counts = Vec::with_capacity(order.len());
    for (device_id, items) in order.into_iter().zip(per_device) {
        if !items.is_empty() {
            unfinished_devices += 1;
        }
        device_counts.push(DeviceGapCount {
            device_id,
            count: items.len(),
        });
    }
    GapCounts {
        total_union: union.len(),
        device_counts,
        unfinished_devices,
    }
}

/// 仅双方索引代次均非空且相同才比较；输出去重排序后的缺项，不跨代相减。
pub fn diff_gap_items(
    local_index_id: &str,
    remote_index_id: &str,
    local_ids: &[String],
    remote_ids: &[String],
) -> GapDiff {
    let comparable = !local_index_id.is_empty()
        && !remote_index_id.is_empty()
        && local_index_id == remote_index_id;
    if !comparable {
        return GapDiff {
            comparable: false,
            missing_locally: Vec::new(),
            missing_remotely: Vec::new(),
        };
    }
    let local: HashSet<&str> = local_ids.iter().map(String::as_str).collect();
    let remote: HashSet<&str> = remote_ids.iter().map(String::as_str).collect();
    let missing_locally: Vec<String> = remote
        .difference(&local)
        .map(|id| (*id).to_string())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let missing_remotely: Vec<String> = local
        .difference(&remote)
        .map(|id| (*id).to_string())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    GapDiff {
        comparable: true,
        missing_locally,
        missing_remotely,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| (*v).to_string()).collect()
    }

    #[test]
    fn union_counts_overlapping_devices_once() {
        let pc = DeviceGap {
            device_id: "pc".to_string(),
            items: ids(&["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a1"]),
        };
        let tablet = DeviceGap {
            device_id: "tablet".to_string(),
            items: ids(&["a1", "a2", "a3", "b1", "b2", "b3", "b4"]),
        };
        let idle = DeviceGap {
            device_id: "idle".to_string(),
            items: vec![],
        };
        let summary = summarize_gap_counts(&[pc, tablet, idle]);
        // 电脑 8 项、平板 7 项、交集 3 项：8 + 7 - 3 = 12
        assert_eq!(summary.total_union, 12);
        assert_eq!(summary.unfinished_devices, 2);
        assert_eq!(summary.device_counts.len(), 3);
        assert_eq!(summary.device_counts[0].device_id, "pc");
        assert_eq!(summary.device_counts[0].count, 8);
        assert_eq!(summary.device_counts[1].device_id, "tablet");
        assert_eq!(summary.device_counts[1].count, 7);
        assert_eq!(summary.device_counts[2].count, 0);
    }

    #[test]
    fn same_generation_diff_dedups_and_sorts() {
        let diff = diff_gap_items(
            "idx-7",
            "idx-7",
            &ids(&["c", "a", "b", "a"]),
            &ids(&["d", "b", "e", "d", "c"]),
        );
        assert!(diff.comparable);
        assert_eq!(diff.missing_locally, ids(&["d", "e"]));
        assert_eq!(diff.missing_remotely, ids(&["a"]));
    }

    #[test]
    fn generation_change_or_missing_index_is_not_comparable() {
        let local = ids(&["a"]);
        let remote = ids(&["b"]);
        for (local_index, remote_index) in
            [("idx-6", "idx-7"), ("", "idx-7"), ("idx-7", ""), ("", "")]
        {
            let diff = diff_gap_items(local_index, remote_index, &local, &remote);
            assert!(!diff.comparable);
            assert!(diff.missing_locally.is_empty());
            assert!(diff.missing_remotely.is_empty());
        }
    }
}

/// 单台设备的对象级差距回执；字段语义与桌面/安卓 GapProtocolStore 一致。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGapReceipt {
    pub device_id: String,
    pub index_id: String,
    pub confirmed: Vec<String>,
    pub pending_send: Vec<String>,
    pub pending_receive: Vec<String>,
    pub pending_apply: Vec<String>,
    pub at: i64,
}

fn sorted_unique(items: &[String]) -> Vec<String> {
    items
        .iter()
        .filter(|id| !id.is_empty())
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// 同代 confirmed 取并集、pending 三组以最新回执为准、at 取较大值；换代清旧进度只保留新代。
pub fn merge_gap_receipt(
    existing: Option<&DeviceGapReceipt>,
    incoming: &DeviceGapReceipt,
) -> DeviceGapReceipt {
    let pending_send = sorted_unique(&incoming.pending_send);
    let pending_receive = sorted_unique(&incoming.pending_receive);
    let pending_apply = sorted_unique(&incoming.pending_apply);
    match existing {
        Some(old) if old.device_id == incoming.device_id && old.index_id == incoming.index_id => {
            let mut confirmed = old.confirmed.clone();
            confirmed.extend(incoming.confirmed.iter().cloned());
            DeviceGapReceipt {
                device_id: incoming.device_id.clone(),
                index_id: incoming.index_id.clone(),
                confirmed: sorted_unique(&confirmed),
                pending_send,
                pending_receive,
                pending_apply,
                at: old.at.max(incoming.at),
            }
        }
        _ => DeviceGapReceipt {
            device_id: incoming.device_id.clone(),
            index_id: incoming.index_id.clone(),
            confirmed: sorted_unique(&incoming.confirmed),
            pending_send,
            pending_receive,
            pending_apply,
            at: incoming.at,
        },
    }
}

#[cfg(test)]
mod receipt_tests {
    use super::*;
    fn r(index: &str, confirmed: &[&str], apply: &[&str], at: i64) -> DeviceGapReceipt {
        DeviceGapReceipt {
            device_id: "B".into(),
            index_id: index.into(),
            confirmed: confirmed.iter().map(|s| s.to_string()).collect(),
            pending_send: vec![],
            pending_receive: vec![],
            pending_apply: apply.iter().map(|s| s.to_string()).collect(),
            at,
        }
    }
    #[test]
    fn gap_receipt_same_generation_unions_and_refreshes_pending() {
        let old = r("g1", &["a", "b"], &["x"], 10);
        let next = r("g1", &["b", "c"], &["y"], 5);
        let merged = merge_gap_receipt(Some(&old), &next);
        assert_eq!(merged.confirmed, vec!["a", "b", "c"]);
        assert_eq!(merged.pending_apply, vec!["y"]);
        assert_eq!(merged.at, 10);
    }
    #[test]
    fn gap_receipt_generation_change_clears_old_progress() {
        let old = r("g1", &["a"], &["x"], 10);
        let next = r("g2", &["c"], &[], 20);
        let merged = merge_gap_receipt(Some(&old), &next);
        assert_eq!(merged.index_id, "g2");
        assert_eq!(merged.confirmed, vec!["c"]);
        assert!(merged.pending_apply.is_empty());
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapSummaryDevice {
    pub device_id: String,
    pub index_id: String,
    pub comparable: bool,
    pub pending_send: Option<usize>,
    pub pending_receive: Option<usize>,
    pub pending_apply: Option<usize>,
    pub unknown: bool,
    pub pending_send_ids: Vec<String>,
    pub pending_receive_ids: Vec<String>,
    pub pending_apply_ids: Vec<String>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapSummaryTotals {
    pub pending_send: usize,
    pub pending_receive: usize,
    pub pending_apply: usize,
    pub total_union: usize,
    pub unfinished_devices: usize,
    pub unknown_devices: usize,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapSummary {
    pub shared_id: String,
    pub local_index_id: String,
    pub devices: Vec<GapSummaryDevice>,
    pub totals: GapSummaryTotals,
}

fn union_count(rows: &[(String, Vec<String>)]) -> (usize, usize) {
    let devices: Vec<DeviceGap> = rows
        .iter()
        .map(|(id, items)| DeviceGap {
            device_id: id.clone(),
            items: items.clone(),
        })
        .collect();
    let counts = summarize_gap_counts(&devices);
    (counts.total_union, counts.unfinished_devices)
}

/// 按查看端有效证据汇总逐设备差距与并集计数；跨代设备标未知且不折零。
pub fn summarize_gap_summary(
    shared_id: &str,
    local_index_id: &str,
    local_ids: &[String],
    receipts: &[DeviceGapReceipt],
) -> GapSummary {
    let local: HashSet<&str> = local_ids.iter().map(String::as_str).collect();
    let mut devices = Vec::new();
    let mut send_rows = Vec::new();
    let mut receive_rows = Vec::new();
    let mut apply_rows = Vec::new();
    let mut union_rows = Vec::new();
    let mut unknown_devices = 0usize;
    for receipt in receipts {
        if receipt.index_id.is_empty() || receipt.index_id != local_index_id {
            unknown_devices += 1;
            devices.push(GapSummaryDevice {
                device_id: receipt.device_id.clone(),
                index_id: receipt.index_id.clone(),
                comparable: false,
                pending_send: None,
                pending_receive: None,
                pending_apply: None,
                unknown: true,
                pending_send_ids: vec![],
                pending_receive_ids: vec![],
                pending_apply_ids: vec![],
                at: receipt.at,
            });
            continue;
        }
        let diff = diff_gap_items(
            local_index_id,
            &receipt.index_id,
            local_ids,
            &receipt.confirmed,
        );
        let mut send = diff.missing_remotely;
        send.extend(receipt.pending_receive.iter().cloned());
        let send: Vec<String> = sorted_unique(&send)
            .into_iter()
            .filter(|id| local.contains(id.as_str()))
            .collect();
        let mut receive = diff.missing_locally;
        receive.extend(receipt.pending_send.iter().cloned());
        let receive: Vec<String> = sorted_unique(&receive)
            .into_iter()
            .filter(|id| !local.contains(id.as_str()))
            .collect();
        let apply = sorted_unique(&receipt.pending_apply);
        devices.push(GapSummaryDevice {
            device_id: receipt.device_id.clone(),
            index_id: receipt.index_id.clone(),
            comparable: true,
            pending_send: Some(send.len()),
            pending_receive: Some(receive.len()),
            pending_apply: Some(apply.len()),
            unknown: false,
            pending_send_ids: send.clone(),
            pending_receive_ids: receive.clone(),
            pending_apply_ids: apply.clone(),
            at: receipt.at,
        });
        let mut union = send.clone();
        union.extend(receive.iter().cloned());
        union.extend(apply.iter().cloned());
        send_rows.push((receipt.device_id.clone(), send));
        receive_rows.push((receipt.device_id.clone(), receive));
        apply_rows.push((receipt.device_id.clone(), apply));
        union_rows.push((receipt.device_id.clone(), union));
    }
    let send_counts = union_count(&send_rows);
    let receive_counts = union_count(&receive_rows);
    let apply_counts = union_count(&apply_rows);
    let union_counts = union_count(&union_rows);
    GapSummary {
        shared_id: shared_id.to_string(),
        local_index_id: local_index_id.to_string(),
        devices,
        totals: GapSummaryTotals {
            pending_send: send_counts.0,
            pending_receive: receive_counts.0,
            pending_apply: apply_counts.0,
            total_union: union_counts.0,
            unfinished_devices: union_counts.1,
            unknown_devices,
            complete: unknown_devices == 0,
        },
    }
}

#[cfg(test)]
mod summary_tests {
    use super::*;
    fn r(id: &str, index: &str, confirmed: &[&str], at: i64) -> DeviceGapReceipt {
        DeviceGapReceipt {
            device_id: id.into(),
            index_id: index.into(),
            confirmed: confirmed.iter().map(|s| s.to_string()).collect(),
            pending_send: vec![],
            pending_receive: vec![],
            pending_apply: vec![],
            at,
        }
    }
    #[test]
    fn gap_summary_counts_union_and_unknown() {
        let receipts = vec![
            r("B", "g1", &["a", "b"], 1),
            r("C", "g1", &["a", "c"], 2),
            r("D", "g2", &["x"], 3),
        ];
        let local: Vec<String> = ["a", "b", "c", "d"].iter().map(|x| x.to_string()).collect();
        let s = summarize_gap_summary("lib", "g1", &local, &receipts);
        assert_eq!(s.devices.len(), 3);
        assert!(s.devices[2].unknown && s.devices[2].pending_send.is_none());
        assert_eq!(s.totals.unknown_devices, 1);
        assert!(!s.totals.complete);
        assert_eq!(s.totals.pending_send, 3);
    }
}
