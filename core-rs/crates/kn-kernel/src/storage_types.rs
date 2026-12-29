//! Schema 48 存储层与亿级检索纯领域值对象（零 IO、零平台依赖）。
use serde::{Deserialize, Serialize};

pub const LIBRARY_SCHEMA_VERSION: i32 = 48;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageOpenResult {
    pub handle: u64,
    pub data_dir: String,
    pub schema_version: i32,
    pub sqlite_version: String,
    pub ascending_todo_priority: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    pub count: i64,
    pub schema_version: i32,
    pub sqlite_version: String,
    pub fts_unindexed: i64,
    pub review_cards: i64,
    pub reading_cards: i64,
    pub review_logs: i64,
    pub reading_logs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvariantViolation {
    pub invariant: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvariantReport {
    pub ok: bool,
    pub violations: Vec<InvariantViolation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryPlanEntry {
    pub name: String,
    pub plan: Vec<String>,
    pub uses_index: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ZoneKind {
    Todo,
    Review,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeContainerRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub position: i64,
    pub total_cards: i64,
    pub due_cards: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeChildRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub folder_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub position: i64,
    pub priority: Option<i64>,
    pub has_children: bool,
    pub updated_at: String,
    pub due_at: Option<i64>,
    pub stage: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeChildrenRequest {
    pub zone: ZoneKind,
    pub container_id: Option<String>,
    pub parent_id: Option<String>,
    pub sort_mode: Option<String>,
    pub after_position: Option<i64>,
    pub after_title: Option<String>,
    pub after_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeChildrenPage {
    pub items: Vec<TreeChildRow>,
    pub has_more: bool,
    pub next_position: Option<i64>,
    pub next_title: Option<String>,
    pub next_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardDetail {
    pub id: String,
    pub parent_id: Option<String>,
    pub folder_id: Option<String>,
    pub source_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub content: String,
    pub answer: String,
    pub content_objects: String,
    pub answer_objects: String,
    pub anchor: Option<String>,
    pub position: i64,
    pub priority: Option<i64>,
    pub revision: i64,
    pub metadata: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub tags: Vec<String>,
    pub review_deck_id: Option<String>,
    pub review_stage: Option<i64>,
    pub review_due_at: Option<i64>,
    pub review_enabled: Option<i64>,
    pub review_state_json: Option<String>,
    pub reading_due_at: Option<i64>,
    pub reading_interval_ms: Option<i64>,
    pub reading_reps: Option<i64>,
    pub reading_enabled: Option<i64>,
    pub system_folder_id: Option<String>,
    pub system_parent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSaveRequest {
    pub id: String,
    pub title: Option<String>,
    pub content: Option<String>,
    pub answer: Option<String>,
    pub content_objects: Option<String>,
    pub answer_objects: Option<String>,
    pub metadata: Option<String>,
    pub priority: Option<Option<i64>>,
    pub tags: Option<Vec<String>>,
    pub defer_fts: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardCreateRequest {
    pub id: Option<String>,
    pub parent_id: String,
    pub folder_id: Option<String>,
    pub source_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub content: Option<String>,
    pub answer: Option<String>,
    pub position: Option<i64>,
    pub priority: Option<i64>,
    pub review_deck_id: Option<String>,
    pub system_folder_id: Option<String>,
    pub now_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseRequest {
    pub query: String,
    pub scope: Option<String>,
    pub container_id: Option<String>,
    pub after_updated_at: Option<String>,
    pub after_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseCardRow {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub folder_id: Option<String>,
    pub review_deck_id: Option<String>,
    pub system_folder_id: Option<String>,
    pub updated_at: String,
    pub created_at: String,
    pub priority: Option<i64>,
    pub stage: Option<i64>,
    pub due_at: Option<i64>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowsePage {
    pub items: Vec<BrowseCardRow>,
    pub has_more: bool,
    pub next_updated_at: Option<String>,
    pub next_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNodeDto {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub folder_id: Option<String>,
    pub degree: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdgeDto {
    pub from: String,
    pub to: String,
    pub kind: String,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNeighborhoodDto {
    pub nodes: Vec<GraphNodeDto>,
    pub edges: Vec<GraphEdgeDto>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingLogCursorRow {
    pub rowid: i64,
    pub event_id: String,
    pub node_id: String,
    pub reviewed_at: i64,
    pub rating: i64,
    pub before_state: String,
    pub after_state: String,
    pub details: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingLogCursorPage {
    pub rows: Vec<TrainingLogCursorRow>,
    pub has_more: bool,
    pub next_rowid: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RescheduleItemUpdate {
    pub node_id: String,
    pub state_json: String,
    pub due_at: i64,
    pub stage: i64,
    pub day_learning: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGradeCommitRequest {
    pub node_id: String,
    pub event_id: String,
    pub reviewed_at: i64,
    pub rating: i64,
    pub algorithm_version: String,
    pub before_state: String,
    pub after_state: String,
    pub details: String,
    pub next_due_at: i64,
    pub next_stage: i64,
    pub day_learning: i64,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoGradeCommitRequest {
    pub node_id: String,
    pub event_id: String,
    pub reviewed_at: i64,
    pub action: String,
    pub before_state: String,
    pub after_state: String,
    pub next_due_at: i64,
    pub next_interval_ms: i64,
    pub next_reps: i64,
    pub enabled: i64,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoReviewGradeRequest {
    pub event_id: String,
    pub node_id: String,
    pub restore_state: String,
    pub restore_due_at: i64,
    pub restore_stage: i64,
    pub restore_day_learning: i64,
    pub undone_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoTodoGradeRequest {
    pub event_id: String,
    pub node_id: String,
    pub restore_due_at: i64,
    pub restore_interval_ms: i64,
    pub restore_reps: i64,
    pub restore_enabled: i64,
    pub undone_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyMigrationSummary {
    pub folders_imported: usize,
    pub decks_imported: usize,
    pub system_folders_imported: usize,
    pub cards_imported: usize,
    pub review_logs_imported: usize,
    pub reading_logs_imported: usize,
    pub relations_imported: usize,
    pub prerequisites_imported: usize,
}
