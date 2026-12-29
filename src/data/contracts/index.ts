/** Data 与 Worker 层统一请求校验及类型契约入口。 */
import * as importTrash from './import-trash';
import * as nodesAnchors from './nodes-anchors';
import * as primitives from './primitives';
import * as relationsZones from './relations-zones';
import * as study from './study';
import * as syncSettings from './sync-settings';

export * from './import-trash';
export * from './nodes-anchors';
export * from './primitives';
export * from './relations-zones';
export * from './study';
export * from './sync-settings';

export const nodeContracts = {
  readCreateRequest: nodesAnchors.readCreateRequest,
  readCreateMemoryChild: nodesAnchors.readCreateMemoryChild,
  readRenameRequest: nodesAnchors.readRenameRequest,
  readSaveInput: nodesAnchors.readSaveInput,
  readKindChange: nodesAnchors.readKindChange,
};

export const anchorContracts = {
  readAnchorSet: nodesAnchors.readAnchorSet,
  readDirectedHighlight: nodesAnchors.readDirectedHighlight,
  readHighlightRemoval: nodesAnchors.readHighlightRemoval,
  readHighlightConversion: nodesAnchors.readHighlightConversion,
  readHighlightMove: nodesAnchors.readHighlightMove,
  signedHighlightMove: nodesAnchors.signedHighlightMove,
  readHighlightMoveUndo: nodesAnchors.readHighlightMoveUndo,
  highlightMovePublication: nodesAnchors.highlightMovePublication,
};

export const relationContracts = {
  zoneId: primitives.zoneId,
  zoneKind: relationsZones.zoneKind,
  zonePage: relationsZones.zonePage,
  zonePlacement: relationsZones.zonePlacement,
  relationKey: relationsZones.relationKey,
  readMemoryUndo: relationsZones.readMemoryUndo,
  readRelationUndo: relationsZones.readRelationUndo,
  readRelationSelection: relationsZones.readRelationSelection,
  readMemoryDrop: relationsZones.readMemoryDrop,
  readHighlightMemoryRelation: relationsZones.readHighlightMemoryRelation,
  readMemoryPrerequisites: relationsZones.readMemoryPrerequisites,
  readRelatedCard: relationsZones.readRelatedCard,
  readMemoryChild: relationsZones.readMemoryChild,
};

export const studyContracts = {
  validPrerequisiteMode: study.validPrerequisiteMode,
  validSessionMode: study.validSessionMode,
  validateStudySubmission: study.validateStudySubmission,
  validateStudyChange: study.validateStudyChange,
};

export const syncContracts = {
  readSettingRead: syncSettings.readSettingRead,
  readSettingWrite: syncSettings.readSettingWrite,
  readSyncSettingsSave: syncSettings.readSyncSettingsSave,
  readSyncChooseContent: syncSettings.readSyncChooseContent,
  readSyncResolveStructure: syncSettings.readSyncResolveStructure,
  readSyncDiscardContent: syncSettings.readSyncDiscardContent,
  readSyncResolveConflict: syncSettings.readSyncResolveConflict,
  readSyncSettingsResolve: syncSettings.readSyncSettingsResolve,
  readSyncRememberConflict: syncSettings.readSyncRememberConflict,
  readSyncArchiveConflict: syncSettings.readSyncArchiveConflict,
  readSyncContentCursor: syncSettings.readSyncContentCursor,
};

export const importTrashContracts = {
  readFileSnapshotLimit: importTrash.readFileSnapshotLimit,
  readFileSnapshotRestore: importTrash.readFileSnapshotRestore,
  readTrashId: importTrash.readTrashId,
  readTrashRestore: importTrash.readTrashRestore,
  readRemoval: importTrash.readRemoval,
  readRetentionDays: importTrash.readRetentionDays,
  validateAssetTrashEmpty: importTrash.validateAssetTrashEmpty,
  readAssetTrashLimit: importTrash.readAssetTrashLimit,
  readAssetTrashId: importTrash.readAssetTrashId,
  readImportAsset: importTrash.readImportAsset,
  readImportAnkiExport: importTrash.readImportAnkiExport,
  readImportSourcePath: importTrash.readImportSourcePath,
};
