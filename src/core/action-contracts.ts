/** IPC 动作名唯一清单与核心强类型请求契约。 */
import type {
  Anchor,
  Asset,
  ChildrenPage,
  CreateInput,
  DirectedHighlightInput,
  FolderCounts,
  Material,
  NodeKind,
  SaveInput,
  TreeNode,
} from './model';

export interface WorkerRequestMessage {
  id: number;
  action: string;
  payload?: unknown;
}

export interface WorkerReplyMessage {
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
  'rename',
  'move',
  'restoreMove',
  'remove',
  'simulateWorkload',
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
  'clearMemoryHistory',
  'saveImageOcclusion',
  'undoImageOcclusion',
  'undoCreation',
  'cardTags',
  'addCardTag',
  'removeCardTag',
  'search',
  'settingGet',
  'settingSet',
  'asset',
  'folders',
  'configGet',
  'configSave',
  'folderCounts',
  'reviewDeckCounts',
  'nodeStudy',
  'setPriority',
  'setStudyEnabled',
  'enrollReadingCard',
  'undoReadingEnrollment',
  'buryCard',
  'undoBuryCard',
  'setCardHold',
  'pauseCard',
  'undoPauseCard',
  'reviewFocus',
  'reviewStart',
  'reviewStop',
  'reviewRefresh',
  'reviewGrade',
  'reviewUndo',
  'readingUnqueue',
  'catalog',
  'catalogTree',
  'directoryPath',
  'deckConfig',
  'deckConfigSave',
  'setPushEnabled',
  'setReadingPosition',
  'changeKind',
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
  'optimizeDeckApply',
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
  'syncOpIndex',
  'syncOpsStream',
  'syncOpsStreamMax',
  'syncOpCursor',
] as const;

export type ActionName = (typeof ACTION_NAMES)[number];

export interface CoreActionContracts {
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
  get: { input: { id: string }; output: Material | null };
  path: { input: { id: string }; output: TreeNode[] };
  anchors: { input: { id: string }; output: Anchor[] };
  save: { input: SaveInput; output: { revision: number } };
  create: { input: CreateInput; output: { node: Material; undoable: boolean } };
  remove: { input: { id: string; mode?: 'single' | 'branch' }; output: unknown };
  search: { input: { query: string; kind?: 'cloze' | 'material' }; output: TreeNode[] };
  cardTags: { input: { id: string }; output: string[] };
  addCardTag: { input: { id: string; tag: string }; output: number };
  removeCardTag: { input: { id: string; tag: string }; output: boolean };
  asset: { input: { id: string }; output: Asset | null };
  folders: { input: undefined; output: TreeNode[] };
  folderCounts: { input: undefined; output: Record<string, FolderCounts> };
  reviewDeckCounts: { input: undefined; output: Record<string, FolderCounts> };
  systemFolderCounts: { input: undefined; output: Record<string, FolderCounts> };
  settingGet: { input: { key: string }; output: unknown };
  settingSet: { input: { key: string; value: unknown }; output: unknown };
  setDirectedHighlight: { input: DirectedHighlightInput; output: { quote: string; start: number } };
  removeHighlight: { input: { id: string; sourceId?: string; prerequisite?: true }; output: boolean };
  openPath: { input: { path: string }; output: unknown };
  openFileLink: { input: { url: string }; output: unknown };
  openImageAsset: { input: { id: string }; output: unknown };
  copyImageAsset: { input: { id: string }; output: unknown };
  revealAttachment: { input: { id: string }; output: unknown };
  cardWindow: { input: { id: string }; output: unknown };
  rename: { input: { id: string; title: string }; output: unknown };
}

export interface BridgeRequest {
  <K extends keyof CoreActionContracts>(
    action: K,
    ...args: undefined extends CoreActionContracts[K]['input']
      ? [payload?: CoreActionContracts[K]['input']]
      : [payload: CoreActionContracts[K]['input']]
  ): Promise<CoreActionContracts[K]['output']>;
  <T = any>(action: ActionName, payload?: unknown): Promise<T>;
}
