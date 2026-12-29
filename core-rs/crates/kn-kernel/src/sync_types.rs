//! 同步协议、三路冲突裁决、网络竞速与 `.kn` 备份包纯领域类型（零 IO、禁用 unsafe）。
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SYNC_CLOCK_TOLERANCE_MS: i64 = 120_000;
pub const PRIORITY_SCALE_ASCENDING: &str = "ascending-v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedSyncHeaders {
    pub protocol: String,
    pub time: String,
    pub nonce: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifySyncRequestInput {
    pub protocol: Option<String>,
    pub time: Option<String>,
    pub nonce: Option<String>,
    pub token: Option<String>,
    pub passphrase: String,
    pub method: String,
    pub path: String,
    pub body: String,
    pub now_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerHandshakeInput {
    pub app: Option<String>,
    pub version: Option<String>,
    pub device_id: Option<String>,
    pub priority_scale: Option<String>,
    pub content_versions: Option<i64>,
    pub study_changes: Option<i64>,
    pub event_receipts: Option<i64>,
    pub discard_receipts: Option<i64>,
    pub now_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventIndexBucket {
    pub bucket: String,
    pub count: usize,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventIndexDiff {
    pub identical: bool,
    pub local_digest: String,
    pub remote_digest: String,
    pub missing_locally: Vec<String>,
    pub missing_remotely: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContentVersionSnapshot {
    pub version_id: String,
    pub parents: Vec<String>,
    pub title: String,
    pub content: String,
    pub answer: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreeWayMergeRequest {
    pub base: Option<ContentVersionSnapshot>,
    pub local: ContentVersionSnapshot,
    pub remote: ContentVersionSnapshot,
    #[serde(default)]
    pub history: Vec<ContentVersionSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThreeWayMergeOutcome {
    pub status: String,
    pub merged: Option<ContentVersionSnapshot>,
    pub conflict_fields: Vec<String>,
    pub lca_version_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingSyncEntry {
    pub key: String,
    pub value: Value,
    pub value_hash: String,
    pub updated_at: i64,
    pub device_id: String,
    #[serde(default)]
    pub ancestors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingMergeOutcome {
    pub key: String,
    pub status: String,
    pub chosen_value: Option<Value>,
    pub chosen_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRetentionPlan {
    pub expired: Vec<String>,
    pub excess: Vec<String>,
    pub prune_all: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnPackageManifest {
    pub format: String,
    pub library_name: String,
    pub schema_version: i32,
    pub exported_at: String,
    pub main_sha256: String,
    pub history_sha256: String,
    pub card_count: i64,
    #[serde(default)]
    pub asset_hashes: Vec<KnAssetHashEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnAssetHashEntry {
    pub id: String,
    pub relative_path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnPackageInspection {
    pub valid: bool,
    pub format: String,
    pub library_name: String,
    pub schema_version: i32,
    pub card_count: i64,
    pub asset_count: usize,
    pub missing_assets: Vec<String>,
    pub main_sha256: String,
    pub history_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnBackupResult {
    pub output_path: String,
    pub format: String,
    pub card_count: i64,
    pub asset_count: usize,
    pub bytes: u64,
    pub manifest_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnImportResult {
    pub target_dir: String,
    pub schema_version: i32,
    pub card_count: i64,
    pub assets_installed: usize,
    pub invariants_ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressRaceResult {
    pub winner: Option<String>,
    pub elapsed_ms: u64,
    pub attempted: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerBeacon {
    pub device_id: String,
    pub device_name: String,
    pub port: u16,
    pub version: String,
    pub priority_scale: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceLineage {
    pub generation: String,
    pub parents: Vec<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ForceRelation {
    Same,
    LocalAhead,
    RemoteAhead,
    SharedAncestors,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceCandidateSource {
    pub relation: ForceRelation,
    pub common_generations: Vec<String>,
    pub peer_device_id: String,
    pub device_name: String,
    pub peer_name: String,
    pub online: bool,
    pub digest: Option<String>,
    pub at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceCandidateEntry {
    pub local_lineage: Option<ForceLineage>,
    pub parents: Option<Vec<Option<String>>>,
    pub generation: String,
    pub peer_device_id: String,
    pub device_name: String,
    pub peer_name: String,
    pub online: bool,
    pub digest: Option<String>,
    pub at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceConflict {
    pub generation: String,
    pub peer_name: String,
    pub peer_device_id: Option<String>,
    pub online: bool,
    pub digest: Option<String>,
    pub at: Option<i64>,
    pub sources: Vec<ForceCandidateSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceInspectionResult {
    pub conflicts: Vec<ForceConflict>,
    pub conflict: Option<ForceConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceConfirmationTarget {
    pub id: String,
    pub grant: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedForceTarget {
    pub device_id: String,
    pub invite_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceAdoptConfirmation {
    pub peer_device_id: String,
    pub generation: String,
    pub digest: String,
    pub local_revision: Option<String>,
    pub targets: Option<Vec<ForceConfirmationTarget>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceConfirmationResult {
    pub valid: bool,
    pub reason: String,
    pub generation: Option<String>,
    pub digest: Option<String>,
    pub peer_device_id: Option<String>,
}
