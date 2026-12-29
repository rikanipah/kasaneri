//! L4 PC N-API 同步协议、冲突裁决与 `.kn` 备份包胶水层（全入口 catch_unwind 保护）。
use kn_facade::sync::{self, DeviceGap, DeviceGapReceipt};
use kn_kernel::{
    AcceptedForceTarget, EventIndexBucket, ForceAdoptConfirmation, ForceCandidateEntry, KnError,
    LanPeerBeacon, PeerHandshakeInput, SettingSyncEntry, ThreeWayMergeRequest,
    VerifySyncRequestInput,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::guard_ffi;

fn to_json<T: serde::Serialize>(val: &T) -> kn_kernel::KnResult<String> {
    serde_json::to_string(val).map_err(|e| KnError::Serialization(e.to_string()))
}

#[napi]
pub fn sync_device_proof(
    passphrase: String,
    challenge: String,
    device_id: String,
) -> Result<String> {
    guard_ffi(|| sync::device_proof(&passphrase, &challenge, &device_id))
}

#[napi]
pub fn sync_token_v1(
    passphrase: String,
    method: String,
    path: String,
    body: String,
) -> Result<String> {
    guard_ffi(|| sync::sync_token_v1(&passphrase, &method, &path, &body))
}

#[napi]
pub fn sync_request_token_v2(
    passphrase: String,
    method: String,
    path: String,
    body: String,
    timestamp: String,
    nonce: String,
) -> Result<String> {
    guard_ffi(|| sync::request_token_v2(&passphrase, &method, &path, &body, &timestamp, &nonce))
}

#[napi]
pub fn sync_signed_headers_json(
    passphrase: String,
    method: String,
    path: String,
    body: String,
    now_ms: f64,
    nonce: Option<String>,
) -> Result<String> {
    guard_ffi(|| {
        let h = sync::signed_headers(
            &passphrase,
            &method,
            &path,
            &body,
            now_ms as i64,
            nonce.as_deref(),
        )?;
        to_json(&h)
    })
}

#[napi]
pub fn sync_verify_request_json(input_json: String) -> Result<u32> {
    guard_ffi(|| {
        let req: VerifySyncRequestInput =
            serde_json::from_str(&input_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        Ok(u32::from(sync::verify_request(&req)?))
    })
}

#[napi]
pub fn sync_check_peer_json(
    peer_json: String,
    expected_version: String,
    local_device_id: String,
    now_ms: f64,
) -> Result<bool> {
    guard_ffi(|| {
        let peer: PeerHandshakeInput =
            serde_json::from_str(&peer_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        sync::check_peer(&peer, &expected_version, &local_device_id, now_ms as i64)?;
        Ok(true)
    })
}

#[napi]
pub fn sync_event_ids_digest(ids_json: String) -> Result<String> {
    guard_ffi(|| {
        let ids: Vec<String> =
            serde_json::from_str(&ids_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        sync::digest_event_ids(&ids)
    })
}

#[napi]
pub fn sync_event_buckets_json(ids_json: String) -> Result<String> {
    guard_ffi(|| {
        let ids: Vec<String> =
            serde_json::from_str(&ids_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::bucket_event_ids(&ids)?)
    })
}

#[napi]
pub fn sync_diff_buckets_json(local_json: String, remote_json: String) -> Result<String> {
    guard_ffi(|| {
        let local: Vec<EventIndexBucket> =
            serde_json::from_str(&local_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        let remote: Vec<EventIndexBucket> = serde_json::from_str(&remote_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::diff_buckets(&local, &remote))
    })
}

#[napi]
pub fn sync_event_diff_json(local_ids_json: String, remote_ids_json: String) -> Result<String> {
    guard_ffi(|| {
        let local: Vec<String> = serde_json::from_str(&local_ids_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        let remote: Vec<String> = serde_json::from_str(&remote_ids_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::diff_events(&local, &remote)?)
    })
}

#[napi]
pub fn sync_merge_content_json(req_json: String) -> Result<String> {
    guard_ffi(|| {
        let req: ThreeWayMergeRequest =
            serde_json::from_str(&req_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::merge_content(&req))
    })
}

#[napi]
pub fn sync_merge_setting_json(local_json: Option<String>, remote_json: String) -> Result<String> {
    guard_ffi(|| {
        let local: Option<SettingSyncEntry> = match local_json {
            Some(s) if !s.trim().is_empty() && s.trim() != "null" => {
                Some(serde_json::from_str(&s).map_err(|e| KnError::Serialization(e.to_string()))?)
            }
            _ => None,
        };
        let remote: SettingSyncEntry = serde_json::from_str(&remote_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::merge_setting(local.as_ref(), &remote))
    })
}

#[napi]
pub fn sync_race_addresses_json(
    addresses_json: String,
    stagger_ms: Option<u32>,
    probe_ms: Option<u32>,
    budget_ms: Option<u32>,
) -> Result<String> {
    guard_ffi(|| {
        let addrs: Vec<String> = serde_json::from_str(&addresses_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::race_addresses(
            &addrs,
            stagger_ms.map(u64::from),
            probe_ms.map(u64::from),
            budget_ms.map(u64::from),
        ))
    })
}

#[napi]
pub fn sync_encode_lan_beacon(beacon_json: String) -> Result<String> {
    guard_ffi(|| {
        let b: LanPeerBeacon = serde_json::from_str(&beacon_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        sync::encode_beacon(&b)
    })
}

#[napi]
pub fn sync_decode_lan_beacon(payload: String) -> Result<String> {
    guard_ffi(|| to_json(&sync::decode_beacon(&payload)?))
}

#[napi]
pub fn sync_auto_delay_ms(consecutive_failures: u32, has_local_dirty: bool) -> Result<f64> {
    guard_ffi(|| Ok(sync::auto_sync_delay_ms(consecutive_failures, has_local_dirty) as f64))
}

#[napi]
pub fn package_pack_backup_json(
    source_dir: String,
    dest_kn_path: String,
    library_name: String,
) -> Result<String> {
    guard_ffi(|| {
        to_json(&sync::pack_backup(
            &source_dir,
            &dest_kn_path,
            &library_name,
        )?)
    })
}

#[napi]
pub fn package_inspect_json(kn_path: String) -> Result<String> {
    guard_ffi(|| to_json(&sync::inspect_package(&kn_path)?))
}

#[napi]
pub fn package_import_v48_json(kn_path: String, target_dir: String) -> Result<String> {
    guard_ffi(|| to_json(&sync::import_package(&kn_path, &target_dir)?))
}

#[napi]
pub fn package_retention_plan_json(
    names_json: String,
    current_name: String,
    retention_days: i32,
    keep_last: u32,
) -> Result<String> {
    guard_ffi(|| {
        let names: Vec<String> =
            serde_json::from_str(&names_json).map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::retention_plan(
            &names,
            &current_name,
            i64::from(retention_days),
            keep_last as usize,
        ))
    })
}

#[napi]
pub fn sync_pristine_for_force(root: String) -> Result<bool> {
    guard_ffi(|| sync::pristine_for_force(std::path::Path::new(&root)))
}

#[napi]
pub fn sync_force_index_json(root: String) -> Result<String> {
    guard_ffi(|| to_json(&sync::force_index(std::path::Path::new(&root))?))
}

#[napi]
pub fn sync_group_force_candidates_json(entries_json: String) -> Result<String> {
    guard_ffi(|| {
        let entries: Vec<ForceCandidateEntry> = serde_json::from_str(&entries_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::group_force_candidates(&entries)?)
    })
}

#[napi]
pub fn sync_validate_force_confirmation_json(
    confirmation_json: String,
    accepted_json: String,
) -> Result<String> {
    guard_ffi(|| {
        let confirmation: ForceAdoptConfirmation = serde_json::from_str(&confirmation_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        let accepted: Vec<AcceptedForceTarget> = serde_json::from_str(&accepted_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::validate_force_confirmation(&confirmation, &accepted))
    })
}

#[napi]
pub fn sync_gap_counts_json(devices_json: String) -> Result<String> {
    guard_ffi(|| {
        let devices: Vec<DeviceGap> = serde_json::from_str(&devices_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::summarize_gap(&devices))
    })
}

#[napi]
pub fn sync_gap_diff_json(
    local_index_id: String,
    remote_index_id: String,
    local_ids_json: String,
    remote_ids_json: String,
) -> Result<String> {
    guard_ffi(|| {
        let local: Vec<String> = serde_json::from_str(&local_ids_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        let remote: Vec<String> = serde_json::from_str(&remote_ids_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::diff_gap(
            &local_index_id,
            &remote_index_id,
            &local,
            &remote,
        ))
    })
}

#[napi]
pub fn sync_merge_gap_receipt_json(
    existing_json: Option<String>,
    incoming_json: String,
) -> Result<String> {
    guard_ffi(|| {
        let existing: Option<DeviceGapReceipt> = match existing_json {
            Some(s) if !s.trim().is_empty() && s.trim() != "null" => {
                Some(serde_json::from_str(&s).map_err(|e| KnError::Serialization(e.to_string()))?)
            }
            _ => None,
        };
        let incoming: DeviceGapReceipt = serde_json::from_str(&incoming_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::merge_gap_receipt(existing.as_ref(), &incoming))
    })
}

#[napi]
pub fn sync_summarize_gap_json(
    shared_id: String,
    local_index_id: String,
    local_ids_json: String,
    receipts_json: String,
) -> Result<String> {
    guard_ffi(|| {
        let local: Vec<String> = serde_json::from_str(&local_ids_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        let receipts: Vec<DeviceGapReceipt> = serde_json::from_str(&receipts_json)
            .map_err(|e| KnError::Serialization(e.to_string()))?;
        to_json(&sync::summarize_gap_all(
            &shared_id,
            &local_index_id,
            &local,
            &receipts,
        ))
    })
}
