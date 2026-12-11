/** IPC 动作名唯一清单与核心强类型请求契约。 */
import type {
  AgainChildCandidate,
  AgainChildSelection,
  Anchor,
  Asset,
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
  DeckConfiguration,
  DirectedHighlightInput,
  DirectoryBranch,
  FolderCounts,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  Material,
  MemoryBranch,
  MemoryTreeSnapshot,
  NodeKind,
  OptimizeRequest,
  OptimizeResult,
  PrerequisiteChange,
  PrerequisiteState,
  RelationRole,
  SaveInput,
  StudySnapshot,
  TreeNode,
  ZoneContainerRemoval,
  ZoneKind,
} from './model';
import type { ReviewSettings, Shortcuts, StudySettings } from './settings';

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
    input: { zone: ZoneKind; id: string; parentId: string | null; position?: number };
    output: boolean;
  };
  zoneRemoveContainer: { input: { zone: ZoneKind; id: string }; output: ZoneContainerRemoval | null };
  zoneRestoreContainer: {
    input: { zone: ZoneKind; snapshot: ZoneContainerRemoval };
    output: boolean;
  };
  zoneMoveCards: {
    input: { zone: ZoneKind; ids: string[]; containerId: string; position?: number | null };
    output: number;
  };
  get: { input: { id: string }; output: Material | null };
  removalRoots: { input: { ids: string[] }; output: { selected: number; roots: TreeNode[] } };
  path: { input: { id: string }; output: TreeNode[] };
  save: { input: SaveInput; output: { revision: number } };
  create: { input: CreateInput; output: { node: Material; undoable: boolean } };
  rename: { input: { id: string; title: string }; output: unknown };
  move: { input: { id: string; parentId: string | null; position?: number }; output: unknown };
  restoreMove: { input: unknown; output: unknown };
  remove: { input: { id: string; mode?: 'single' | 'branch' }; output: { destinationId: string | null } | unknown };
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
  addCardTag: { input: { id: string; tag: string }; output: number };
  removeCardTag: { input: { id: string; tag: string }; output: boolean };
  search: { input: { query: string; kind?: 'cloze' | 'material' }; output: TreeNode[] };
  folders: { input: undefined; output: TreeNode[] };
  changeKind: { input: { id: string; kind: Exclude<NodeKind, 'folder'> }; output: unknown };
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

export interface StudyActionContracts {
  systemFolderCounts: { input: undefined; output: Record<string, number> };
  folderCounts: { input: undefined; output: Record<string, FolderCounts> };
  reviewDeckCounts: { input: undefined; output: Record<string, FolderCounts> };
  simulateWorkload: { input: unknown; output: unknown };
  reviewAgainDependents: {
    input: { sessionId: string; token: string; revision: number };
    output: AgainChildCandidate[];
  };
  recordForgotten: { input: { id: string }; output: unknown };
  resetMemory: { input: { id: string }; output: unknown };
  clearMemoryHistory: { input: { id: string }; output: unknown };
  configGet: {
    input: undefined;
    output: { settings: StudySettings; shortcuts: Shortcuts };
  };
  configSave: {
    input: { settings: Partial<StudySettings>; shortcuts: Partial<Shortcuts> };
    output: { settings: StudySettings; shortcuts: Shortcuts };
  };
  nodeStudy: { input: { id: string }; output: unknown };
  setPriority: { input: { id: string; priority: number | null; reading?: boolean }; output: unknown };
  setStudyEnabled: {
    input: { id: string; enabled: boolean; memoryMode?: 'preserve' | 'new' };
    output: unknown;
  };
  setStudyEnabledBatch: { input: { ids: string[]; enabled: boolean }; output: unknown[] };
  restoreStudyEnabledBatch: { input: { changes: unknown[]; preserveBurial?: boolean }; output: unknown };
  enrollReadingCard: {
    input: {
      sessionId: string;
      token: string;
      revision: number;
      id: string;
      memoryMode?: 'preserve' | 'new';
    };
    output: { snapshot: StudySnapshot | null; change?: unknown };
  };
  undoReadingEnrollment: {
    input: { change: unknown; sessionId?: string; previousDeckId?: string };
    output: StudySnapshot | null;
  };
  buryCard: {
    input: { sessionId: string; token: string; revision: number };
    output: { snapshot: StudySnapshot | null; change: unknown };
  };
  undoBuryCard: { input: { change: unknown; sessionId?: string }; output: StudySnapshot | null };
  setCardHold: { input: { id: string; hold: boolean }; output: unknown };
  pauseCard: {
    input: { sessionId: string; token: string; revision: number };
    output: { snapshot: StudySnapshot | null; change: unknown };
  };
  undoPauseCard: { input: { change: unknown; sessionId?: string }; output: StudySnapshot | null };
  reviewFocus: { input: { id: string; mode?: 'cards' | 'reading' }; output: StudySnapshot | null };
  reviewStart: {
    input: { folderId?: string | null; mode?: 'cards' | 'reading' } | undefined;
    output: StudySnapshot;
  };
  reviewStop: { input: { mode: 'cards' | 'reading' } | undefined; output: boolean };
  reviewRefresh: {
    input: { mode?: 'cards' | 'reading'; sessionId?: string } | undefined;
    output: StudySnapshot | null;
  };
  reviewGrade: {
    input: {
      sessionId: string;
      token: string;
      revision: number;
      rating?: 1 | 2 | 3 | 4;
      action?: 'read' | 'later' | 'soon' | 'dismiss';
      position?: number;
      againChildren?: AgainChildSelection[];
    };
    output: StudySnapshot | null;
  };
  reviewUndo: { input: { sessionId?: string; eventId?: string }; output: StudySnapshot | null };
  readingUnqueue: { input: { id: string }; output: unknown };
  deckConfig: { input: { folderId: string }; output: DeckConfiguration };
  deckConfigSave: {
    input: { folderId: string; overrides: Partial<ReviewSettings> | null };
    output: DeckConfiguration;
  };
  setPushEnabled: { input: { id: string; enabled: boolean }; output: unknown };
  setReadingPosition: { input: { id: string; position: number }; output: unknown };
  cardInfo: { input: { id: string }; output: unknown };
  statistics: { input: { folderId?: string | null; range?: string; days?: number } | undefined; output: unknown };
  readingStatistics: {
    input: { folderId?: string | null; range?: string; days?: number } | undefined;
    output: unknown;
  };
  optimizeDeck: { input: OptimizeRequest; output: OptimizeResult };
  optimizeDeckApply: { input: { folderId: string }; output: OptimizeResult };
  retentionReport: {
    input: { folderId?: string | null; days?: number };
    output: {
      cards: number;
      days: number;
      historyCount: number;
      results: Array<{ retention: number; total: number; peak: number }>;
    };
  };
  optimizeDeckList: {
    input: undefined;
    output: Array<{ folderId: string; title: string; count: number }>;
  };
}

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

export interface SyncActionContracts {
  syncOpIndex: { input: unknown; output: unknown };
  syncOpsStream: { input: unknown; output: unknown };
  syncOpsStreamMax: { input: undefined; output: number };
  syncOpCursor: { input: unknown; output: unknown };
}

export interface HostActionContracts {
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
  trashList: {
    input: { limit?: number } | undefined;
    output: Array<{ id: string; title: string; kind: NodeKind; deletedAt: number }>;
  };
  trashRestore: { input: { id: string }; output: { parentId: string | null; title: string } | null };
  trashPurge: { input: { id: string }; output: boolean };
  trashCleanup: { input: { retentionDays?: number } | undefined; output: number };
  cardWindow: { input: { id: string }; output: unknown };
  openPath: { input: { path: string }; output: unknown };
  pickFileLink: { input: undefined; output: { name: string; url: string } | null };
  openFileLink: { input: { url: string }; output: unknown };
  openImageAsset: { input: { id: string }; output: unknown };
  copyImageAsset: { input: { id: string }; output: unknown };
  revealAttachment: { input: { id: string }; output: unknown };
  importAnkiBundle: { input: unknown; output: unknown };
  importAnkiPackage: {
    input: undefined;
    output: {
      cards: number;
      skippedCards: number;
      decks: number;
      history: number;
      media: number;
      missingMedia: string[];
    } | null;
  };
  importAnkiDirectory: {
    input: undefined;
    output: {
      cards: number;
      skippedCards: number;
      decks: number;
      history: number;
      media: number;
      missingMedia: string[];
    } | null;
  };
  importMarkdownSystem: {
    input: undefined;
    output: { folders: number; cards: number; skippedCards: number; media: number; missingMedia: string[] } | null;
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
  <K extends keyof CoreActionContracts>(
    action: K,
    ...args: undefined extends CoreActionContracts[K]['input']
      ? [payload?: CoreActionContracts[K]['input']]
      : [payload: CoreActionContracts[K]['input']]
  ): Promise<CoreActionContracts[K]['output']>;
  <T = unknown>(action: ActionName, payload?: unknown): Promise<T>;
}
