export { createArchive, unpackArchive, watchArchives, due } from '../src/app/archives';
export { archiveRoot, prune, versions, retained } from '../src/app/archive-store';
export { compareArchive } from '../src/data/archive-compare';
export { replaceArchiveExtras } from '../src/app/archive-restore';
export { startReplacement, recoverReplacement } from '../src/app/restore-journal';
export { inconsistentHistory } from '../src/data/history-pair';
export { writeRecoveryReport } from '../src/data/recovery-report';
export { Repository } from '../src/data/database';
export { migrateRelationsV48, migrateNodePriorityV48, migrateTodoAlgorithmV48 } from '../src/data/migrations';
export { queryGraphData } from '../src/data/graph';
export {
  createZoneTreeAdapter,
  buildContainerTargets,
  filterContainerTargets,
  pushRecentTarget,
  mountZoneTriage,
} from '../src/features/zone-tree';
export { packDirectoryToZipStream } from '../src/app/zip-stream';
export { importAsset, importVault, writeStudyFiles } from '../src/data/transfer';
export { cardParts } from '../src/core/card';
export {
  makeAnchor,
  locateAnchor,
  anchorRanges,
  anchorSpans,
  remapAnchor,
  transformRanges,
  resolveRanges,
  documentStamp,
} from '../src/content/anchors';
export { tagLabel, tagFromLabel, splitTags } from '../src/core/tags';
export { assetEmbeds, formatAssetEmbed, parseAssetEmbed } from '../src/core/image-occlusion';
export { saveImageOcclusion, undoImageOcclusion } from '../src/data/image-occlusion';
export { StudyService } from '../src/study/study';
export { CardDependencies } from '../src/study/prerequisites';
export { CardCatalog } from '../src/catalog';
export { boundedCount, materializedCount } from '../src/catalog/query';
export {
  appendSyncOp,
  maxSyncOpSeq,
  readSyncOpCursor,
  syncOpIndexId,
  syncOpWindow,
  touchSyncOp,
  writeSyncOpCursor,
} from '../src/sync/op-reducers';
export { CardRelations } from '../src/data/relations';
export { DirectoryProjection } from '../src/folders/directory';
export { DeckProfiles } from '../src/folders/decks';
export { importAnkiExport, importAnkiSource, importMarkdownToSystem } from '../src/data/transfer';
export {
  computeMinimumRecommendedRetention,
  listOptimizationDecks,
  optimizationGlobalSummary,
  optimizationFingerprint,
  optimizeParameters,
  retentionReport,
} from '../src/study/analytics';
export {
  applySyncOps,
  collectSyncIds,
  createEventIndexReader,
  collectSyncOps,
  isValidIncomingSyncOp,
  parseLeechEffect,
  previousOperationAt,
  reduceIncomingSyncOp,
  replayPendingSyncOps,
} from '../src/sync/op-reducers';
export { collectMemoryGarbage, recordMemoryEvent } from '../src/sync/op-reducers';
export {
  resolveSyncConflict,
  applySyncDecisions,
  collectSyncDecisions,
  syncDecisionFor,
  isObsoleteConflict,
  syncDecisionDispute,
} from '../src/sync/conflicts';
export {
  canonicalShortcut,
  normalizeSettings,
  normalizeShortcuts,
  shortcutFromEvent,
  DEFAULT_SHORTCUTS,
  DEFAULT_SETTINGS,
  COMMANDS,
} from '../src/core/settings';
export { createBackupService } from '../src/app/backup';
export { writeBackupPackage } from '../src/app/backup-package';
export { registerBackupIpc } from '../src/app/library-host/backup-ipc';
export { snapshotsToPrune, SNAPSHOT_PREFIX } from '../src/core/snapshot-retention';
export { readSnapshotSchemaVersion } from '../src/app/snapshot-schema';
export { writeSnapshot, validateSnapshot, restoreSnapshot } from '../src/app/snapshot';
export { moveAcrossVolumes, moveLibrary, recoverLibraryMove } from '../src/app/library-move';
export { recordStudyChange } from '../src/sync/op-reducers';
export { exchangeHistory } from '../src/sync/runtime/history-exchange';
export { bindRepositoryOperations } from '../src/worker/repository-operations';
export { pushEvents, streamSync } from '../src/sync/runtime/event-transfer';
export { ShareDraft } from '../src/ui/preferences/sync-overview/sharing';
export { createSharingHost } from '../src/app/library-host/sharing';
export { DatabaseClient } from '../src/app/database-client';
export { LocalUiState } from '../src/app/local-state';
export {
  DEFAULT_LIBRARY_ID,
  checkedLibraryPaths,
  initializeNamedDefault,
  previewLibraryMigration,
  createLibraryEntry,
  isLibrarySyncEnabled,
  readLibraryRegistry,
  registerLibraryAtPath,
  removeLibraryEntry,
  renameLibraryEntry,
  resolveLibraryPaths,
  setActiveLibrary,
  setLibrarySyncEnabled,
} from '../src/app/libraries';
export { exportLibraryPackage, extractLibraryPackage, importLibraryAsNew } from '../src/app/library-package';
export { exportSelectedCardsToDirectory, mergeLibraryIntoRepository, removeExportedNodes } from '../src/data/transfer';
export { createSyncRequestVerifier, signedSyncHeaders, syncToken } from '../src/sync/auth-transport';
export {
  chooseContentVersion,
  inspectContentVersions,
  makeContentVersion,
  mergeContentVersions,
  validateContentVersion,
} from '../src/sync/content-sync';
export { ContentAssets, localContentAsset } from '../src/sync/content-sync';
export { ContentJournal } from '../src/sync/content-sync';
export { exchangeReadingPoints, withReadingPointSave } from '../src/sync/content-sync';
export { READING_POINT_HANDLERS } from '../src/worker/handlers/reading-points';
export { createSyncHttpServer } from '../src/sync/auth-transport';
export {
  createChangePush,
  isLocalChangeAction,
  LOCAL_CHANGE_ACTIONS,
  LOCAL_CHANGE_DELAY_MS,
} from '../src/sync/op-reducers';
export {
  firstReachable,
  ADDRESS_PROBE_STAGGER_MS,
  ADDRESS_PROBE_TIMEOUT_MS,
  ADDRESS_PROBE_BUDGET_MS,
} from '../src/sync/auth-transport';
export { failureKind, SYNC_FAILURE_KINDS } from '../src/sync/auth-transport';
export { deviceProof, syncPeerPost } from '../src/sync/auth-transport';
export { syncErrorMessage, fetchCauseDetail } from '../src/sync/auth-transport';
export { pullContentVersions, pullAsset, ASSET_PARALLEL_CHUNKS } from '../src/sync/auth-transport';
export { CONTENT_ASSET_CHUNK } from '../src/sync/content-sync';
export { projectStoredDocuments, readDocuments, storeDocuments } from '../src/content/document';
export {
  broadcastAddresses,
  parseAnnounce,
  isLanAddress,
  isVirtualInterface,
  loadDiscoveryCache,
  serializeDiscoveryCache,
} from '../src/sync/auth-transport';
export { parseSearch } from '../src/catalog/search-syntax';
export { parseCardSearch, prefixClauses } from '../src/core/search-filter';
export { mountSyncIndicator, syncIndicatorState } from '../src/ui/preferences';
export { createUndoStack } from '../src/ui/primitives/undo-stack';
export {
  renderer as markdownRenderer,
  renderFormula,
  latexMarkdownExtension,
  getDocScanCache,
  shouldUseFastSyntaxMode,
  mergeIntervals,
  unhydratedGaps,
  IntervalSet,
  getPlacedMaxSpan,
  buildMathHighlight,
  attachmentField,
  setAttachmentObjects,
  copyEditorObjects,
  insertDocumentIntoEditor,
  pasteEditorObjects,
  clipboardAttachmentType,
  addReadingPoint,
  clearReadingPointFlash,
  defaultReadingPointName,
  flashingReadingPointId,
  isReadingPointVisible,
  listReadingPoints,
  locateReadingPoint,
  readingPointExtension,
  readingPointField,
  removeReadingPoint,
  renameReadingPoint,
  setReadingPointVisibility,
  visibleReadingPoints,
} from '../src/ui/editor';
export { attachmentCharacter, validAttachmentDocument } from '../src/core/attachment-document';
export { EditorView } from '@codemirror/view';
export { EditorState } from '@codemirror/state';
export { history, invertedEffects, isolateHistory, redo, undo } from '@codemirror/commands';
export {
  SYNC_SETTING_KEYS,
  isSyncSettingKey,
  normalizeIncomingSetting,
  settingsHash,
  settingVersionId,
  validateSettingsSnapshot,
  isCompatibleFsrsPair,
} from '../src/settings/sync';

export { parseBuildIdentity, hasPeerBuildMismatch } from '../src/core/build-identity';
export { readWindowFlags } from '../src/ui/workspace';
export { createCardCreators } from '../src/ui/workspace/card-creation';
export { newNode, recordCreation } from '../src/ui/workspace/node-actions';
export {
  directCreateSourceId,
  readingSessionCredential,
  withReadingSession,
} from '../src/ui/workspace/creation-session';

export { storedScheduleConflicts, rememberScheduleConflict, archiveScheduleConflict } from '../src/sync/conflicts';
export { createSyncService, backoffDelay, runSyncWithPeer } from '../src/sync/runtime';
export { notifyLocalChange } from '../src/sync/runtime/round-scheduler';
export {
  EventIdSet,
  eventBucketDigests,
  eventBucketDifference,
  eventBucketReply,
  eventIdsDigest,
  eventIndexReply,
  eventIndexDifference,
} from '../src/sync/op-reducers';
export { ACTION_NAMES } from '../src/core/action-contracts';

export { clampTreeSplit } from '../src/ui/trees';
export { parseInlineTitleMath } from '../src/ui/trees';
export { writeDirectoryMove } from '../src/data/directory-moves';
export { WorkerTaskQueue, isLowPriorityAction, LOW_PRIORITY_ACTIONS } from '../src/worker/worker-queue';
export {
  BinaryHeap,
  assembleReadingPriorityQueue,
  assembleReviewPriorityQueue,
  clampPriority,
  disperseByAncestorPath,
  inheritPriority,
  priorityBucketWeight,
} from '../src/core/priority-queue';

export {
  HIGHLIGHT_KEYS,
  SYSTEM_HIGHLIGHT_KEYS,
  createDefaultHighlightVisibility,
  normalizeHighlightVisibility,
  systemZoneHighlights,
  effectiveHighlightVisibility,
  zoneHighlightKeys,
  isHighlightControlVisible,
  toggleHighlightVisibility,
  isHighlightToggleActive,
} from '../src/core/settings';
export {
  READING_POINTS_SETTING_PREFIX,
  MAX_STORED_READING_POINTS,
  readingPointsSettingKey,
  normalizeStoredReadingPoints,
  serializeReadingPoints,
  readingPointsForSection,
  normalizeReadingPointSection,
} from '../src/ui/editor';
export {
  DEFAULT_READING_POINT_FLASH_MS,
  OUTLINE_MODES,
  OutlineReadingPointController,
  createOutlineTarget,
  normalizeOutlineMode,
  outlineReadingPointItems,
  outlineFlashScheduler,
} from '../src/ui/editor';
export { buildReadingPointDecorations } from '../src/ui/editor';
export {
  CARD_VIEW_STATE_PREFIX,
  MAX_VIEW_POSITION,
  cardViewStateKey,
  normalizeCardViewPosition,
  normalizeCardViewState,
  resolveOpenViewPosition,
  createCardViewStateStore,
} from '../src/ui/workspace';
export { LoadBalancer, constrainedFuzzBounds, stableRandom } from '../src/study/deck-scheduler';
export {
  dayStartMs,
  offsetStudyDayStart,
  studyDayInterval,
  studyDayIndex,
  createStudyDayLocator,
  validStudyDate,
  studyHistoryCutoff,
} from '../src/core/study-day';
export { todoOrigin, evaluateTodo, retimeTodo } from '../src/core/todo-cycle';
export { balancedReviewDay } from '../src/core/study-fuzz';
export {
  algorithmOverdueDays,
  isVisibleByActualDue,
  relativeOverdueRate,
  resolveReadingReadInterval,
  resolveThreeLayerInterval,
  reviewStateInterval,
  roundAlgorithmDays,
} from '../src/core/study-interval';
export {
  clearConflictKey,
  clearEventType,
  decideClearOfflineConflicts,
  latestClearSnapshots,
  planClearConflictChoice,
  planClearChoiceBatch,
  prepareClearChoiceConfirmation,
  confirmClearChoiceBatch,
} from '../src/sync/op-reducers';
export { summarizeReschedulePreview } from '../src/core/reschedule-preview';

export { openWithBackupV48 } from '../src/data/open-v48';
export { openLibraryV48, prepareLibraryV48 } from '../src/app/open-library-v48';

import { resolveClearRatings as chooseClearRatings } from '../src/sync/op-reducers';
import { replayClearedRatings } from '../src/study/clear-replay';
export { listClearRatings } from '../src/sync/op-reducers';
export function resolveClearRatings(
  db: Parameters<typeof chooseClearRatings>[0],
  input: Parameters<typeof chooseClearRatings>[1],
) {
  return chooseClearRatings(db, input, replayClearedRatings);
}

export { collectClearMarkers, applyClearMarkers } from '../src/study/clear-exchange';
import { applyClearDecisions as receiveClearDecisions } from '../src/sync/op-reducers';
export { collectClearDecisions } from '../src/sync/op-reducers';
export function applyClearDecisions(db: Parameters<typeof receiveClearDecisions>[0], items: unknown) {
  return receiveClearDecisions(db, items, replayClearedRatings);
}
export { linuxDataDirectory, usesLibraryChooser } from '../src/app/paths';
export {
  childLibraryDestination,
  inspectLibraryDestination,
  onboardingDefaults,
  validateLibraryChoice,
  prepareLibraryStartup,
} from '../src/app/startup-library';
export { pullReadingPoints } from '../src/sync/auth-transport';
export { actualTodoDue } from '../src/reading/actual-due';
export { rankedTodo } from '../src/reading/queue/ranked';
export {
  fsrs6Float32ForgettingCurve,
  fsrs6Float32NextInterval,
  fsrs6Float32Step,
  wrapFsrs6Scheduler,
} from '../src/core/fsrs6-f32';
export { getRustCore, isRustCoreLoaded, rustCoreVersion } from '../src/core/rust-core';
export { RustStorageSession, RustSqliteConnection } from '../src/data/rust-storage-client';
export { rustSync } from '../src/sync/rust-sync-client';
export { requestToken } from '../src/sync/auth-transport';
export { expiredSnapshots } from '../src/core/snapshot-retention';
export { complexImageMarkers } from '../src/core/complex-image-markers';

export { forceIndexChanges } from '../src/app/force-index';
export { createRestoreChannel, distributeRestore } from '../src/app/restore-distribution';
export { saveBeforeRestore } from '../src/app/snapshot';
export { diffTextSegments } from '../src/core/text-diff';
export { buildAssetRelativePath, isValidAssetRelativePath, safeAssetFilename } from '../src/core/asset-path';
export { pruneArchivedSwap } from '../src/app/restore-prune';
export {
  collectTrees,
  exchangeTrees,
  listTreeConflicts,
  resolveTreeConflict,
  planSelection,
  applySelectionWrites,
} from '../src/sync/tree-sync';
export { judgeTreeConflict, planTreeExchange, planTreeSelection, planTreeDeleteLinkage } from '../src/sync/conflicts/tree-judge';

export { createShareBook } from '../src/sync/runtime/share-book';
export { validGrant } from '../src/sync/runtime/library-sharing';

export { sendBlock, receiveBlock, blockSize } from '../src/app/restore-blocks';
