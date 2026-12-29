/** IPC 动作名唯一清单与核心强类型请求契约。 */
import type { AnkiImportResult, MarkdownImportResult } from './models';
import type { ZoneNameUndo } from './zone-name-undo';
import type {
  Anchor,
  Asset,
  FileSnapshotContracts,
  CardRelation,
  CardRelationCandidate,
  CardRelationKey,
  CardRelationKind,
  CatalogPage,
  CatalogQuery,
  CatalogTreeBranch,
  ChildrenPage,
  ConvertHighlightInput,
  CreateInput,
  DirectedHighlightInput,
  DirectoryBranch,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  Material,
  MemoryBranch,
  MemoryTreeSnapshot,
  NodeKind,
  PrerequisiteChange,
  PrerequisiteState,
  RelationRole,
  SaveInput,
  TreeNode,
  ZoneContainerRemoval,
  ZoneKind,
} from './model';

export interface WorkerRequestMessage {
  id: number;
  action: string;
  payload?: unknown;
}

interface WorkerErrorCounts {
  conflictCount?: number;
  clearedCount?: number;
}

/** 错误只透传批量冲突数量，避免把其他附加字段带出数据库线程。 */
export function workerErrorCounts(value: unknown): WorkerErrorCounts {
  const counts: WorkerErrorCounts = {};
  if (!value || typeof value !== 'object') return counts;
  for (const key of ['conflictCount', 'clearedCount'] as const) {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof field === 'number' && Number.isSafeInteger(field) && field > 0) counts[key] = field;
  }
  return counts;
}

export interface WorkerReplyMessage extends WorkerErrorCounts {
  ready?: true;
  fatal?: string;
  id?: number;
  error?: string;
  result?: unknown;
}

export const ACTION_NAMES = [
  'info',
  'children',
  'directoryBranches',
  'zoneContainers',
  'zoneChildren',
  'zoneBranches',
  'zonePath',
  'zoneCreateContainer',
  'zoneRenameContainer',
  'zoneMoveContainer',
  'zoneRemoveContainer',
  'zoneRestoreContainer',
  'zoneMoveCards',
  'systemFolderCounts',
  'get',
  'removalRoots',
  'path',
  'anchors',
  'setAnchor',
  'setDirectedHighlight',
  'convertHighlight',
  'removeHighlight',
  'pasteHighlight',
  'undoHighlightPaste',
  'save',
  'create',
  'openDiary',
  'rename',
  'move',
  'restoreMove',
  'remove',
  'clearFolder',
  'removeSelection',
  'simulateWorkload',
  'minimumRetention',
  'moveCards',
  'restoreMovedCards',
  'moveAsParent',
  'restoreParentMove',
  'placeDirectCards',
  'undoDirectCards',
  'setStudyEnabledBatch',
  'restoreStudyEnabledBatch',
  'createMemoryChild',
  'cardRelations',
  'memoryTree',
  'searchRelatedCards',
  'addRelatedCard',
  'addMemoryChild',
  'addMemoryPrerequisites',
  'addHighlightMemoryRelation',
  'dropMemoryChild',
  'dropMemoryParent',
  'relateMemoryCards',
  'restoreMemoryEdges',
  'memoryEdges',
  'moveMemoryChild',
  'removeCardRelation',
  'removeCurrentCardRelations',
  'restoreCardRelations',
  'removeAllCardRelations',
  'searchPrerequisites',
  'setPrerequisite',
  'reviewAgainDependents',
  'recordForgotten',
  'resetMemory',
  'resetTodoMemory',
  'clearMemoryHistory',
  'saveImageOcclusion',
  'undoImageOcclusion',
  'undoCreation',
  'cardTags',
  'allTags',
  'leechCount',
  'laterCount',
  'addCardTag',
  'removeCardTag',
  'search',
  'settingGet',
  'settingSet',
  'asset',
  'folders',
  'configGet',
  'configSave',
  'configPreview',
  'configConfirm',
  'configPreviewCancel',
  'deckConfigPreview',
  'deckConfigConfirm',
  'folderCounts',
  'reviewDeckCounts',
  'nodeStudy',
  'previewStudyEnrollment',
  'setPriority',
  'setStudyEnabled',
  'enrollReadingCard',
  'undoReadingEnrollment',
  'buryCard',
  'undoBuryCard',
  'setCardHold',
  'setRetentionBatch',
  'pauseCard',
  'undoPauseCard',
  'reviewFocus',
  'reviewStart',
  'reviewStop',
  'reviewRefresh',
  'reviewGrade',
  'gradeTreeReading',
  'reviewUndo',
  'readingUnqueue',
  'catalog',
  'catalogTree',
  'directoryPath',
  'deckConfig',
  'deckConfigSave',
  'setTodoBuried',
  'setPushEnabled',
  'setReadingPosition',
  'changeKind',
  'undoChangeKind',
  'cardInfo',
  'statistics',
  'readingStatistics',
  'graphData',
  'assetUsage',
  'assetTrashUnused',
  'assetTrashList',
  'assetRestore',
  'assetPurge',
  'nodeMetadata',
  'optimizeDeck',
  'optimizeBatchDraft',
  'optimizeBatch',
  'optimizeDeckApply',
  'fileSnapshotList',
  'fileSnapshotCompare',
  'fileSnapshotRestore',
  'trashList',
  'trashRestore',
  'trashPurge',
  'trashCleanup',
  'retentionReport',
  'optimizeDeckList',
  'cardWindow',
  'openPath',
  'pickFileLink',
  'openFileLink',
  'openImageAsset',
  'copyImageAsset',
  'revealAttachment',
  'importAnkiBundle',
  'importAnkiPackage',
  'importAnkiDirectory',
  'importMarkdownSystem',
  'exportStudyFiles',
  'syncOpIndex',
  'syncOpsStream',
  'syncOpsStreamMax',
  'syncOpCursor',
] as const;

export type ActionName = (typeof ACTION_NAMES)[number];

export interface NodeActionContracts {
  children: {
    input:
      | {
          parentId?: string | null;
          cursor?: { position: number; id: string } | null;
          limit?: number;
          types?: NodeKind[];
        }
      | undefined;
    output: ChildrenPage;
  };
  directoryBranches: { input: { ids: string[]; types?: NodeKind[] }; output: DirectoryBranch[] };
  directoryPath: { input: { id: string; types?: NodeKind[] }; output: TreeNode[] };
  zoneContainers: { input: { zone: ZoneKind }; output: TreeNode[] };
  zoneChildren: {
    input: {
      zone: ZoneKind;
      parentId?: string | null;
      cursor?: { position: number; id: string } | null;
      limit?: number;
      reviewTreeContinuation?: true;
    };
    output: ChildrenPage;
  };
  zoneBranches: { input: { zone: ZoneKind; ids: string[] }; output: DirectoryBranch[] };
  zonePath: { input: { zone: ZoneKind; id: string }; output: TreeNode[] };
  zoneCreateContainer: {
    input: { zone: ZoneKind; title: string; parentId?: string | null; position?: number };
    output: string;
  };
  zoneRenameContainer: { input: { zone: ZoneKind; id: string; title: string }; output: boolean };
  zoneMoveContainer: {
    input: { zone: ZoneKind; id: string; parentId: string | null; position?: number } & {
      peerId?: string | null;
      after?: boolean;
      nameUndo?: ZoneNameUndo;
    };
    output: ZoneNameUndo | undefined;
  };
  zoneRemoveContainer: {
    input: { zone: ZoneKind; id: string; single?: boolean; onlyIfEmpty?: boolean };
    output: ZoneContainerRemoval | null;
  };
  zoneRestoreContainer: {
    input: { zone: ZoneKind; snapshot: ZoneContainerRemoval };
    output: undefined;
  };
  zoneMoveCards: {
    input: { zone: ZoneKind; cardIds: string[]; containerId: string; peerId?: string | null; after?: boolean };
    output: undefined;
  };
  get: { input: { id: string }; output: Material | null };
  removalRoots: { input: { ids: string[] }; output: { selected: number; roots: TreeNode[] } };
  path: { input: { id: string }; output: TreeNode[] };
  save: { input: SaveInput; output: { revision: number; pointNames?: string[] } };
  openDiary: { input: undefined; output: { node: Material; created: boolean; folderCreated: boolean } };
  create: { input: CreateInput; output: { node: Material; undoable: boolean } };
  rename: { input: { id: string; title: string }; output: unknown };
  move: { input: { id: string; parentId: string | null; position?: number }; output: unknown };
  restoreMove: { input: unknown; output: unknown };
  removeSelection: { input: { ids: string[]; roots: string[] }; output: string[] };
  remove: { input: { id: string; mode?: 'single' | 'branch' }; output: { destinationId: string | null } | unknown };
  clearFolder: { input: { id: string }; output: { cleared: number; deletedAt: number | null } };
  moveCards: {
    input: { ids: string[]; parentId: string | null; position?: number };
    output: unknown;
  };
  restoreMovedCards: { input: unknown; output: unknown };
  moveAsParent: {
    input: { id: string; targetId: string };
    output: unknown;
  };
  restoreParentMove: { input: unknown; output: unknown };
  placeDirectCards: { input: unknown; output: unknown };
  undoDirectCards: { input: unknown; output: unknown };
  undoCreation: {
    input: { id: string; anchorParentId?: string | null; anchor?: Anchor | null };
    output: { parentId: string | null; anchor: Anchor | null };
  };
  cardTags: { input: { id: string }; output: string[] };
  allTags: { input: undefined; output: Array<{ tag: string; count: number }> };
  leechCount: { input: { id: string }; output: number };
  laterCount: { input: { id: string }; output: number };
  addCardTag: { input: { id: string; tag: string }; output: number };
  removeCardTag: { input: { id: string; tag: string }; output: boolean };
  search: { input: { query: string; kind?: 'cloze' | 'material' }; output: TreeNode[] };
  folders: { input: undefined; output: TreeNode[] };
  changeKind: { input: { id: string; kind: Exclude<NodeKind, 'folder'> }; output: unknown };
  undoChangeKind: { input: unknown; output: unknown };
  nodeMetadata: { input: { id: string; metadata?: unknown }; output: unknown };
  catalog: { input: CatalogQuery | undefined; output: CatalogPage };
  catalogTree: {
    input: { parentId?: string | null; ids?: string[]; query?: string };
    output: CatalogTreeBranch[];
  };
}

export interface AnchorActionContracts {
  anchors: { input: { id: string }; output: Array<{ id: string; anchor: Anchor }> };
  setAnchor: {
    input: { id: string; from: number; to: number; section?: 'question' | 'answer' };
    output: Anchor | null;
  };
  setDirectedHighlight: { input: DirectedHighlightInput; output: { quote: string; start: number } };
  convertHighlight: { input: ConvertHighlightInput; output: boolean };
  removeHighlight: { input: { id: string; sourceId?: string; prerequisite?: true }; output: boolean };
  pasteHighlight: { input: HighlightPasteInput; output: HighlightPasteResult };
  undoHighlightPaste: { input: HighlightPasteUndo; output: { revision: number } };
  saveImageOcclusion: { input: unknown; output: unknown };
  undoImageOcclusion: { input: unknown; output: unknown };
}

import type { StudyActionContracts } from './action-contracts-study';
export type { StudyActionContracts };
export interface RelationActionContracts {
  createMemoryChild: { input: unknown; output: unknown };
  cardRelations: { input: { id: string }; output: CardRelation[] };
  memoryTree: { input: { id: string; branch?: MemoryBranch }; output: MemoryTreeSnapshot };
  searchRelatedCards: {
    input: { id: string; query: string; kind?: CardRelationKind; role?: RelationRole };
    output: CardRelationCandidate[];
  };
  addRelatedCard: {
    input: { id: string; targetId: string; kind?: CardRelationKind; role?: RelationRole };
    output: CardRelationKey;
  };
  addMemoryChild: { input: { id: string; childId: string }; output: unknown };
  addMemoryPrerequisites: { input: { id: string; prerequisiteIds: string[] }; output: unknown };
  addHighlightMemoryRelation: { input: unknown; output: unknown };
  dropMemoryChild: { input: { id: string; childId: string }; output: unknown };
  dropMemoryParent: { input: { id: string; parentId: string }; output: unknown };
  relateMemoryCards: { input: unknown; output: unknown };
  restoreMemoryEdges: { input: unknown; output: unknown };
  memoryEdges: { input: { id: string }; output: unknown };
  moveMemoryChild: { input: unknown; output: unknown };
  removeCardRelation: { input: CardRelationKey; output: boolean };
  removeCurrentCardRelations: { input: { id: string }; output: unknown };
  restoreCardRelations: { input: unknown; output: unknown };
  removeAllCardRelations: { input: { id: string }; output: unknown };
  searchPrerequisites: { input: { id: string; query: string }; output: CardRelationCandidate[] };
  setPrerequisite: {
    input: PrerequisiteChange;
    output: PrerequisiteState;
  };
  graphData: {
    input: { scope?: 'global' | 'local'; centerId?: string | null; folderId?: string | null } | undefined;
    output: unknown;
  };
}

export interface SyncOp {
  id: string;
  kind: 'fsrs' | 'reading' | 'schedule' | 'memory';
  nodeId: string;
  reviewedAt: number;
  rating: number | null;
  action: string | null;
  algorithmVersion: string | null;
  beforeState: string;
  afterState: string;
  details: string;
  undoneAt: number | null;
}

export interface SyncActionContracts {
  syncOpIndex: { input: { readOnly?: boolean } | undefined; output: string | null };
  syncOpsStream: {
    input: { sinceSeq: number; limit: number; indexId?: string; studyChanges?: 1 };
    output:
      | { indexId: string; ops: SyncOp[]; nextSeq: number; more: boolean; reset?: never }
      | { indexId: string; ops: []; nextSeq: 0; more: false; reset: true };
  };
  syncOpsStreamMax: { input: undefined; output: number };
  syncOpCursor: { input: { deviceId: string; indexId: string; seq?: number }; output: number };
}

export type SyncOpAction = keyof SyncActionContracts;

// 这些动作已完成输入和输出收口，不能再通过宽泛重载跳过调用检查。
export type StrictAction =
  | keyof FileSnapshotContracts
  | SyncOpAction
  | 'openDiary'
  | 'zoneRestoreContainer'
  | 'zoneMoveCards'
  | 'setCardHold'
  | 'setRetentionBatch'
  | 'pauseCard'
  | 'undoPauseCard'
  | 'buryCard'
  | 'undoBuryCard';

export interface SyncOpRequest {
  (action: 'syncOpIndex', payload?: { readOnly?: false }): Promise<string>;
  <K extends keyof SyncActionContracts>(
    action: K,
    ...args: undefined extends SyncActionContracts[K]['input']
      ? [payload?: SyncActionContracts[K]['input']]
      : [payload: SyncActionContracts[K]['input']]
  ): Promise<SyncActionContracts[K]['output']>;
}

import type { TrashActionContracts } from './action-contracts-trash';

export interface HostActionContracts extends FileSnapshotContracts, TrashActionContracts {
  info: { input: undefined; output: unknown };
  settingGet: { input: { key: string }; output: unknown };
  settingSet: { input: { key: string; value: unknown }; output: unknown };
  asset: { input: { id: string }; output: Asset | null };
  assetUsage: {
    input: { limit?: number } | undefined;
    output: { count: number; totalBytes: number; assets: Array<Asset & { usedBy: number }>; dir: string };
  };
  assetTrashUnused: { input: undefined; output: { count: number; bytes: number } };
  assetTrashList: { input: undefined; output: Array<Asset & { deletedAt: number }> };
  assetRestore: { input: { id: string }; output: boolean };
  assetPurge: { input: { id: string }; output: boolean };
  cardWindow: { input: { id: string }; output: unknown };
  openPath: { input: { path: string }; output: unknown };
  pickFileLink: { input: undefined; output: { name: string; url: string } | null };
  openFileLink: { input: { url: string }; output: unknown };
  openImageAsset: { input: { id: string }; output: unknown };
  copyImageAsset: { input: { id: string }; output: unknown };
  revealAttachment: { input: { id: string }; output: unknown };
  importAnkiBundle: HostActionContracts['importAnkiPackage'];
  importAnkiPackage: {
    input: { taskId: string } | undefined;
    output: AnkiImportResult | { cancelled: true } | null;
  };
  importAnkiDirectory: HostActionContracts['importAnkiPackage'];
  exportStudyFiles: {
    input: { format: 'anki' | 'markdown'; memory: boolean; media: boolean };
    output: { path: string; cards: number; media: number } | null;
  };
  importMarkdownSystem: {
    input: { taskId: string } | undefined;
    output: MarkdownImportResult | { cancelled: true } | null;
  };
}
export interface CoreActionContracts
  extends NodeActionContracts,
    AnchorActionContracts,
    StudyActionContracts,
    RelationActionContracts,
    SyncActionContracts,
    HostActionContracts {}

type MissingContract = Exclude<ActionName, keyof CoreActionContracts>;
const _assertAllActionsTyped: MissingContract extends never ? true : never = true;
void _assertAllActionsTyped;

export interface BridgeRequest {
  (action: 'syncOpIndex', payload?: { readOnly?: false }): Promise<string>;
  <K extends keyof CoreActionContracts>(
    action: K,
    ...args: undefined extends CoreActionContracts[K]['input']
      ? [payload?: CoreActionContracts[K]['input']]
      : [payload: CoreActionContracts[K]['input']]
  ): Promise<CoreActionContracts[K]['output']>;
  <T = unknown>(action: Exclude<ActionName, StrictAction>, payload?: unknown): Promise<T>;
}
