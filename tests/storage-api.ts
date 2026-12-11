export { Repository } from '../src/data/database';
export {
  createZoneTreeAdapter,
  buildContainerTargets,
  filterContainerTargets,
  pushRecentTarget,
  mountZoneTriage,
} from '../src/features/zone-tree';
export { importVault, importAsset } from '../src/data/import-vault';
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
export { CardDependencies } from '../src/study/card-dependencies';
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
} from '../src/sync/op-stream';
export { CardRelations } from '../src/data/card-relations';
export { DirectoryProjection } from '../src/folders/directory';
export { DeckProfiles } from '../src/folders/decks';
export { importAnkiExport } from '../src/data/import-anki';
export { importAnkiSource } from '../src/data/import-anki-package';
export { importMarkdownToSystem } from '../src/data/import-markdown-system';
export {
  computeMinimumRecommendedRetention,
  listOptimizationDecks,
  optimizeParameters,
  retentionReport,
} from '../src/study/optimizer';
export {
  applySyncOps,
  collectSyncIds,
  createEventIndexReader,
  collectSyncOps,
  replayPendingSyncOps,
} from '../src/sync/engine';
export { collectMemoryGarbage, recordMemoryEvent } from '../src/sync/memory-ops';
export {
  resolveSyncConflict,
  applySyncDecisions,
  collectSyncDecisions,
  syncDecisionFor,
  isObsoleteConflict,
  syncDecisionDispute,
} from '../src/sync/resolve-conflict';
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
export { mergeLibraryIntoRepository } from '../src/data/merge-library';
export { exportSelectedCardsToDirectory, removeExportedNodes } from '../src/data/export-cards';
export { createSyncRequestVerifier, signedSyncHeaders, syncToken } from '../src/sync/request-auth';
export {
  chooseContentVersion,
  inspectContentVersions,
  makeContentVersion,
  mergeContentVersions,
  validateContentVersion,
} from '../src/sync/content-versions';
export { ContentAssets, localContentAsset } from '../src/sync/content-assets';
export { ContentJournal } from '../src/sync/content-journal';
export { createSyncHttpServer } from '../src/sync/server';
export {
  createChangePush,
  isLocalChangeAction,
  LOCAL_CHANGE_ACTIONS,
  LOCAL_CHANGE_DELAY_MS,
} from '../src/sync/local-changes';
export {
  firstReachable,
  ADDRESS_PROBE_STAGGER_MS,
  ADDRESS_PROBE_TIMEOUT_MS,
  ADDRESS_PROBE_BUDGET_MS,
} from '../src/sync/address-race';
export { failureKind, SYNC_FAILURE_KINDS } from '../src/sync/failure-kind';
export { syncPeerPost } from '../src/sync/peers';
export { syncErrorMessage, fetchCauseDetail } from '../src/sync/error-message';
export { pullContentVersions, pullAsset, ASSET_PARALLEL_CHUNKS } from '../src/sync/content-transport';
export { CONTENT_ASSET_CHUNK } from '../src/sync/content-assets';
export { projectStoredDocuments, readDocuments, storeDocuments } from '../src/content/document';
export {
  broadcastAddresses,
  parseAnnounce,
  isLanAddress,
  isVirtualInterface,
  loadDiscoveryCache,
  serializeDiscoveryCache,
} from '../src/sync/lan-discovery';
export { parseSearch } from '../src/catalog/search-syntax';
export { parseCardSearch, prefixClauses } from '../src/core/search-filter';
export { syncIndicatorState } from '../src/ui/sync-indicator';
export { renderer as markdownRenderer, renderFormula, latexMarkdownExtension } from '../src/ui/editor-markdown';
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
export { readWindowFlags } from '../src/ui/card-window';

export { storedScheduleConflicts, rememberScheduleConflict, archiveScheduleConflict } from '../src/sync/conflict-store';
export { createSyncService, backoffDelay } from '../src/sync/runtime';
export { runSyncWithPeer } from '../src/sync/runtime-peer';
export {
  EventIdSet,
  eventBucketDigests,
  eventBucketDifference,
  eventBucketReply,
  eventIdsDigest,
  eventIndexReply,
  eventIndexDifference,
} from '../src/sync/event-index';
export { ACTION_NAMES } from '../src/core/action-contracts';
export { getDocScanCache, shouldUseFastSyntaxMode, mergeIntervals, unhydratedGaps } from '../src/ui/editor-decorations';
export { IntervalSet } from '../src/ui/editor-fast-scan';
export { getPlacedMaxSpan, buildMathHighlight } from '../src/ui/editor-anchor-decorations';
export { clampTreeSplit } from '../src/ui/tree-splitter';
export { parseInlineTitleMath } from '../src/ui/tree-controls';
export { writeDirectoryMove } from '../src/data/directory-moves';
export { WorkerTaskQueue, isLowPriorityAction, LOW_PRIORITY_ACTIONS } from '../src/worker/worker-queue';
