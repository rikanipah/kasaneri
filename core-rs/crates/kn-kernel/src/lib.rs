//! L1 纯领域模型、强类型错误码与不变量定义（零 IO、零平台依赖、禁用 unsafe）。
#![forbid(unsafe_code)]

mod error;
mod fsrs6_types;
mod storage_types;
mod sync_types;

pub use error::{KnError, KnResult};
pub use fsrs6_types::{
    CmrrCurvePoint, CmrrOptions, CmrrResult, DecayFactor, Fsrs6ComparisonScores,
    Fsrs6CsvConvertInput, Fsrs6ForwardInput, Fsrs6HistoryEntry, Fsrs6ItemsWithCardIds,
    Fsrs6MemoryState, Fsrs6OptimizeConfig, Fsrs6StepInput, Fsrs6TrainingItem, Fsrs6TrainingReview,
    FuzzBounds, ModelEvaluation, Rating, RetentionBucket, RetentionDayBounds,
    RetentionReportOutput, RetentionRowInput, TimezoneSpec, FSRS6_DEFAULT_WEIGHTS,
    FSRS6_WEIGHT_COUNT,
};
pub use storage_types::{
    BrowseCardRow, BrowsePage, BrowseRequest, CardCreateRequest, CardDetail, CardSaveRequest,
    GraphEdgeDto, GraphNeighborhoodDto, GraphNodeDto, InvariantReport, InvariantViolation,
    LegacyMigrationSummary, QueryPlanEntry, RescheduleItemUpdate, ReviewGradeCommitRequest,
    StorageInfo, StorageOpenResult, TodoGradeCommitRequest, TrainingLogCursorPage,
    TrainingLogCursorRow, TreeChildRow, TreeChildrenPage, TreeChildrenRequest, TreeContainerRow,
    UndoReviewGradeRequest, UndoTodoGradeRequest, ZoneKind, LIBRARY_SCHEMA_VERSION,
};
pub use sync_types::{
    AcceptedForceTarget, AddressRaceResult, ContentVersionSnapshot, EventIndexBucket,
    EventIndexDiff, ForceAdoptConfirmation, ForceCandidateEntry, ForceCandidateSource,
    ForceConfirmationResult, ForceConfirmationTarget, ForceConflict, ForceInspectionResult,
    ForceLineage, ForceRelation, KnAssetHashEntry, KnBackupResult, KnImportResult,
    KnPackageInspection, KnPackageManifest, LanPeerBeacon, PeerHandshakeInput, SettingMergeOutcome,
    SettingSyncEntry, SignedSyncHeaders, SnapshotRetentionPlan, ThreeWayMergeOutcome,
    ThreeWayMergeRequest, VerifySyncRequestInput, PRIORITY_SCALE_ASCENDING,
    SYNC_CLOCK_TOLERANCE_MS,
};
