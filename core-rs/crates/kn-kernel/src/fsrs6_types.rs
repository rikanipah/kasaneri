//! FSRS-6 纯领域值对象与默认 21 维权重常量（严格限定 FSRS-6）。
use serde::{Deserialize, Serialize};

use crate::{KnError, KnResult};

pub const FSRS6_WEIGHT_COUNT: usize = 21;

pub const FSRS6_DEFAULT_WEIGHTS: [f32; FSRS6_WEIGHT_COUNT] = [
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835,
    0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum Rating {
    Again = 1,
    Hard = 2,
    Good = 3,
    Easy = 4,
}

impl Rating {
    pub fn from_u8(value: u8) -> KnResult<Self> {
        match value {
            1 => Ok(Self::Again),
            2 => Ok(Self::Hard),
            3 => Ok(Self::Good),
            4 => Ok(Self::Easy),
            _ => Err(KnError::InvalidInput(format!(
                "评分必须在 1..=4 之间，收到 {value}"
            ))),
        }
    }

    pub fn as_u8(self) -> u8 {
        self as u8
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6MemoryState {
    pub stability: f32,
    pub difficulty: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecayFactor {
    pub decay: f32,
    pub factor: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6StepInput {
    pub weights: Vec<f32>,
    pub memory: Option<Fsrs6MemoryState>,
    pub elapsed_days: f32,
    pub rating: u8,
    #[serde(default = "default_true")]
    pub enable_short_term: bool,
    pub retrievability: Option<f32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6HistoryEntry {
    pub rating: u8,
    pub delta_t: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6ForwardInput {
    pub weights: Vec<f32>,
    pub history: Vec<Fsrs6HistoryEntry>,
    pub initial_state: Option<Fsrs6MemoryState>,
    #[serde(default = "default_true")]
    pub enable_short_term: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FuzzBounds {
    pub lower: i64,
    pub upper: i64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CmrrOptions {
    pub maximum_interval: Option<u32>,
    pub horizon_days: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CmrrCurvePoint {
    pub retention: f64,
    pub workload_index: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CmrrResult {
    pub recommended_retention: f64,
    pub min_workload_index: f64,
    pub curve: Vec<CmrrCurvePoint>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6TrainingReview {
    pub rating: u8,
    pub delta_t: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6TrainingItem {
    pub reviews: Vec<Fsrs6TrainingReview>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEvaluation {
    pub log_loss: f64,
    pub rmse_bins: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6ComparisonScores {
    pub current: ModelEvaluation,
    pub candidate: ModelEvaluation,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6OptimizeConfig {
    pub enable_short_term: bool,
    pub num_relearning_steps: Option<usize>,
    pub num_epochs: Option<usize>,
    pub batch_size: Option<usize>,
    pub seed: Option<u64>,
    pub max_seq_len: Option<usize>,
    pub learning_rate: Option<f64>,
    pub gamma: Option<f64>,
}

impl Default for Fsrs6OptimizeConfig {
    fn default() -> Self {
        Self {
            enable_short_term: true,
            num_relearning_steps: Some(1),
            num_epochs: Some(8),
            batch_size: Some(512),
            seed: Some(42),
            max_seq_len: Some(64),
            learning_rate: Some(0.04),
            gamma: Some(1.0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6CsvConvertInput {
    pub csv: String,
    pub next_day_starts_at: i32,
    pub timezone_or_offset: TimezoneSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TimezoneSpec {
    Name(String),
    OffsetMinutes(i32),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fsrs6ItemsWithCardIds {
    pub items: Vec<Fsrs6TrainingItem>,
    pub card_ids: Vec<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionRowInput {
    pub at: i64,
    pub rating: u8,
    pub last_review_ms: Option<i64>,
    pub anki_last_ivl: Option<f64>,
    pub anki_type: Option<i32>,
    pub difficulty: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionBucket {
    pub key: String,
    pub pass: u64,
    pub total: u64,
    pub rate: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionReportOutput {
    pub overall: RetentionBucket,
    pub periods: Vec<RetentionBucket>,
    pub hard: RetentionBucket,
    pub easy: RetentionBucket,
    pub young: RetentionBucket,
    pub mature: RetentionBucket,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionDayBounds {
    pub today_start: i64,
    pub tomorrow_start: i64,
    pub yesterday_start: i64,
    pub last_week_start: i64,
    pub last_week_end: i64,
}

fn default_true() -> bool {
    true
}
