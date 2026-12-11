export { Repository } from '../src/data/database';
export {
  createZoneTreeAdapter,
  buildContainerTargets,
  filterContainerTargets,
  pushRecentTarget,
  mountZoneTriage,
} from '../src/features/zone-tree';
export { importAsset, importVault } from '../src/data/transfer';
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
export { seedDefaultLibrary } from '../src/data/seed-library';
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
  optimizeParameters,
  retentionReport,
} from '../src/study/analytics';
export {
  applySyncOps,
  collectSyncIds,
  createEventIndexReader,
  collectSyncOps,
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
  normalizeSettings,
  normalizeShortcuts,
  shortcutFromEvent,
  DEFAULT_SHORTCUTS,
  DEFAULT_SETTINGS,
  COMMANDS,
} from '../src/core/settings';
export { snapshotsToPrune, SNAPSHOT_PREFIX } from '../src/core/snapshot-retention';
export { readSnapshotSchemaVersion } from '../src/app/snapshot-schema';
export { writeSnapshot, validateSnapshot, restoreSnapshot } from '../src/app/snapshot';
export { DatabaseClient } from '../src/app/database-client';
export { LocalUiState } from '../src/app/local-state';
export {
  DEFAULT_LIBRARY_ID,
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
export { syncPeerPost } from '../src/sync/auth-transport';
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
export { syncIndicatorState } from '../src/ui/preferences';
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
} from '../src/ui/editor';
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

export { storedScheduleConflicts, rememberScheduleConflict, archiveScheduleConflict } from '../src/sync/conflicts';
export { createSyncService, backoffDelay, runSyncWithPeer } from '../src/sync/runtime';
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
