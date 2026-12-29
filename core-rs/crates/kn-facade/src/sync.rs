//! 同步协议、三路冲突裁决、网络竞速与 `.kn` 备份包统一业务门面（严禁 unsafe）。
pub use kn_storage_v48::force_index::{force_index, pristine_for_force};
use std::path::Path;

use kn_kernel::{
    AcceptedForceTarget, AddressRaceResult, EventIndexBucket, EventIndexDiff,
    ForceAdoptConfirmation, ForceCandidateEntry, ForceConfirmationResult, ForceInspectionResult,
    KnBackupResult, KnImportResult, KnPackageInspection, KnResult, LanPeerBeacon,
    PeerHandshakeInput, SettingMergeOutcome, SettingSyncEntry, SignedSyncHeaders,
    SnapshotRetentionPlan, ThreeWayMergeOutcome, ThreeWayMergeRequest, VerifySyncRequestInput,
};
use kn_sync::auth::{
    check_peer_handshake as raw_check_peer, device_proof as raw_device_proof,
    request_token_v2 as raw_request_token, signed_sync_headers as raw_signed_headers,
    sync_token_v1 as raw_sync_token_v1, verify_sync_request as raw_verify_request,
};
use kn_sync::conflicts::{merge_synced_setting, three_way_merge_content};
use kn_sync::event_index::{
    compute_event_diff, diff_bucket_keys, event_ids_digest, event_index_buckets,
};
use kn_sync::force_inspection::{check_force_confirmation, group_force_conflicts};
use kn_sync::gap_index::{
    diff_gap_items, merge_gap_receipt as raw_merge_gap_receipt, summarize_gap_counts,
    summarize_gap_summary,
};
pub use kn_sync::gap_index::{DeviceGap, DeviceGapReceipt, GapCounts, GapDiff, GapSummary};
use kn_sync::network::{
    broadcast_lan_beacon, decode_lan_beacon, encode_lan_beacon, next_auto_sync_delay_ms,
    race_tcp_addresses,
};
use kn_sync::package::{
    import_kn_to_v48_dir, inspect_kn_package, pack_kn_backup, plan_snapshot_retention,
};

pub fn device_proof(passphrase: &str, challenge: &str, device_id: &str) -> KnResult<String> {
    raw_device_proof(passphrase, challenge, device_id)
}

pub fn sync_token_v1(passphrase: &str, method: &str, path: &str, body: &str) -> KnResult<String> {
    raw_sync_token_v1(passphrase, method, path, body)
}

pub fn request_token_v2(
    passphrase: &str,
    method: &str,
    path: &str,
    body: &str,
    timestamp: &str,
    nonce: &str,
) -> KnResult<String> {
    raw_request_token(passphrase, method, path, body, timestamp, nonce)
}

pub fn signed_headers(
    passphrase: &str,
    method: &str,
    path: &str,
    body: &str,
    now_ms: i64,
    nonce: Option<&str>,
) -> KnResult<SignedSyncHeaders> {
    raw_signed_headers(passphrase, method, path, body, now_ms, nonce)
}

pub fn verify_request(input: &VerifySyncRequestInput) -> KnResult<u16> {
    raw_verify_request(input, None)
}

pub fn check_peer(
    peer: &PeerHandshakeInput,
    expected_version: &str,
    local_device_id: &str,
    now_ms: i64,
) -> KnResult<()> {
    raw_check_peer(peer, expected_version, local_device_id, now_ms)
}

pub fn digest_event_ids(ids: &[String]) -> KnResult<String> {
    event_ids_digest(ids)
}

pub fn bucket_event_ids(ids: &[String]) -> KnResult<Vec<EventIndexBucket>> {
    event_index_buckets(ids)
}

pub fn diff_buckets(local: &[EventIndexBucket], remote: &[EventIndexBucket]) -> Vec<String> {
    diff_bucket_keys(local, remote)
}

pub fn diff_events(local_ids: &[String], remote_ids: &[String]) -> KnResult<EventIndexDiff> {
    compute_event_diff(local_ids, remote_ids)
}

pub fn merge_content(req: &ThreeWayMergeRequest) -> ThreeWayMergeOutcome {
    three_way_merge_content(req)
}

pub fn merge_setting(
    local: Option<&SettingSyncEntry>,
    remote: &SettingSyncEntry,
) -> SettingMergeOutcome {
    merge_synced_setting(local, remote)
}

pub fn race_addresses(
    addresses: &[String],
    stagger_ms: Option<u64>,
    probe_ms: Option<u64>,
    budget_ms: Option<u64>,
) -> AddressRaceResult {
    race_tcp_addresses(addresses, stagger_ms, probe_ms, budget_ms)
}

pub fn encode_beacon(beacon: &LanPeerBeacon) -> KnResult<String> {
    encode_lan_beacon(beacon)
}

pub fn decode_beacon(payload: &str) -> KnResult<LanPeerBeacon> {
    decode_lan_beacon(payload)
}

pub fn send_lan_beacon(port: u16, beacon: &LanPeerBeacon) -> KnResult<usize> {
    broadcast_lan_beacon(port, beacon)
}

pub fn auto_sync_delay_ms(consecutive_failures: u32, has_local_dirty: bool) -> u64 {
    next_auto_sync_delay_ms(consecutive_failures, has_local_dirty)
}

pub fn pack_backup(
    source_dir: &str,
    dest_kn_path: &str,
    library_name: &str,
) -> KnResult<KnBackupResult> {
    pack_kn_backup(Path::new(source_dir), Path::new(dest_kn_path), library_name)
}

pub fn inspect_package(kn_path: &str) -> KnResult<KnPackageInspection> {
    inspect_kn_package(Path::new(kn_path))
}

pub fn import_package(kn_path: &str, target_dir: &str) -> KnResult<KnImportResult> {
    import_kn_to_v48_dir(Path::new(kn_path), Path::new(target_dir))
}

pub fn retention_plan(
    names: &[String],
    current_name: &str,
    retention_days: i64,
    keep_last: usize,
) -> SnapshotRetentionPlan {
    plan_snapshot_retention(names, current_name, retention_days, keep_last)
}

pub fn group_force_candidates(entries: &[ForceCandidateEntry]) -> KnResult<ForceInspectionResult> {
    group_force_conflicts(entries)
}

pub fn validate_force_confirmation(
    confirmation: &ForceAdoptConfirmation,
    accepted: &[AcceptedForceTarget],
) -> ForceConfirmationResult {
    check_force_confirmation(confirmation, accepted)
}

pub fn summarize_gap(devices: &[DeviceGap]) -> GapCounts {
    summarize_gap_counts(devices)
}

pub fn diff_gap(
    local_index_id: &str,
    remote_index_id: &str,
    local_ids: &[String],
    remote_ids: &[String],
) -> GapDiff {
    diff_gap_items(local_index_id, remote_index_id, local_ids, remote_ids)
}

pub fn merge_gap_receipt(
    existing: Option<&DeviceGapReceipt>,
    incoming: &DeviceGapReceipt,
) -> DeviceGapReceipt {
    raw_merge_gap_receipt(existing, incoming)
}

pub fn summarize_gap_all(
    shared_id: &str,
    local_index_id: &str,
    local_ids: &[String],
    receipts: &[DeviceGapReceipt],
) -> GapSummary {
    summarize_gap_summary(shared_id, local_index_id, local_ids, receipts)
}
