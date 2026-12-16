/** 跨层通用的强类型动作请求契约，避免 UI 与功能分区反向依赖后端服务。 */
import type { ActionName, BridgeRequest, CoreActionContracts } from '../action-contracts';
import type { ImageOcclusionInput, ImageOcclusionUndo } from '../image-occlusion';
import type { Shortcuts, StudySettings } from '../settings';
import type { Asset, OpenedCardFlags } from './host';
import type { CardRelationKey, RelationRole } from './relations';
import type { StudySnapshot } from './study';

export type ConfigurationSnapshot = {
  ascendingTodoPriority?: boolean;
  settings: StudySettings;
  shortcuts: Shortcuts;
  algorithm: string;
};

export type StudyChangeRecord = { id: string; before: unknown; after: unknown; eventId?: string };
export type PriorityEvent = { eventId: string; expected: number | null; undo?: boolean };
export type StrictCardFlags = OpenedCardFlags & { enabled: boolean; reviewEnabled: boolean; pushEnabled: boolean };

export type StudyRequestOverrides = {
  configGet: { input: undefined; output: ConfigurationSnapshot };
  configConfirm: { input: { token: string }; output: ConfigurationSnapshot };
  configSave: {
    input: { settings: Partial<StudySettings>; shortcuts: Partial<Shortcuts> };
    output: ConfigurationSnapshot;
  };
  nodeStudy: { input: { id: string }; output: StrictCardFlags | null };
  setCardHold: { input: { id: string; hold: boolean; undoGroup?: string }; output: string | undefined };
  setStudyEnabled: {
    input: { id: string; enabled: boolean; memoryMode?: 'preserve' | 'new' };
    output: StudyChangeRecord | null;
  };
  setPriority: {
    input: {
      id: string;
      priority: number | null;
      priorityEvent?: PriorityEvent;
      reading?: { sessionId: string; token: string; revision: number; position: number };
    };
    output: StudySnapshot | undefined;
  };
  buryCard: {
    input: { sessionId: string; token: string; revision: number };
    output: { change: StudyChangeRecord; study: StudySnapshot };
  };
  pauseCard: {
    input: { sessionId: string; token: string; revision: number };
    output: { change: StudyChangeRecord | null; study: StudySnapshot };
  };
  undoBuryCard: { input: { change: StudyChangeRecord; sessionId: string }; output: StudySnapshot | null };
  undoPauseCard: { input: { change: StudyChangeRecord | null; sessionId?: string }; output: StudySnapshot | null };
  enrollReadingCard: {
    input: {
      sessionId: string;
      token: string;
      revision: number;
      id: string;
      memoryMode: 'preserve' | 'new';
      useDefaultDeck?: true;
    };
    output: { change: StudyChangeRecord | null; study: StudySnapshot; previousDeckId?: string };
  };
  undoReadingEnrollment: {
    input: { change: StudyChangeRecord; sessionId?: string; previousDeckId?: string };
    output: StudySnapshot | null;
  };
  reviewUndo: { input: { eventId: string; sessionId?: string } | { sessionId: string }; output: StudySnapshot | null };
  recordForgotten: { input: { id: string }; output: string };
  readingUnqueue: { input: { id: string; sessionId: string }; output: StudySnapshot | null };
  reviewRefresh: {
    input: { mode?: 'cards' | 'reading'; sessionId?: string } | undefined;
    output: StudySnapshot | null;
  };
  reviewGrade: { input: CoreActionContracts['reviewGrade']['input']; output: StudySnapshot };
};

export type StudyRequest = {
  (action: 'resetTodoMemory', payload: { ids: string[] }): Promise<StudyChangeRecord[]>;
  (action: 'resetTodoMemory', payload: { id: string }): Promise<StudyChangeRecord>;
  <K extends ActionName>(
    action: K,
    ...args: K extends keyof StudyRequestOverrides
      ? undefined extends StudyRequestOverrides[K]['input']
        ? [payload?: StudyRequestOverrides[K]['input']]
        : [payload: StudyRequestOverrides[K]['input']]
      : undefined extends CoreActionContracts[K]['input']
        ? [payload?: CoreActionContracts[K]['input']]
        : [payload: CoreActionContracts[K]['input']]
  ): Promise<
    K extends keyof StudyRequestOverrides ? StudyRequestOverrides[K]['output'] : CoreActionContracts[K]['output']
  >;
};

export type RelatedCardRequest = { id: string; targetId: string; relation?: RelationRole };
export type MemoryChildRequest = {
  id: string;
  targetId: string;
  requirePrerequisite?: boolean;
  requireParentPrerequisite?: boolean;
};
export type MemoryDrop = { zone: 'parent' | 'child' | 'sibling'; ids: string[]; targetId: string };
export type MemoryChange = {
  kind: 'parent' | 'prerequisite' | 'related';
  id: string;
  targetId: string | null;
  previous?: string | null;
  relatedRole?: RelationRole | null;
  converted?: Array<{ id: string; anchorId: string; targetId: string; role: RelationRole }>;
};
export type RestorableRelation = CardRelationKey & { relatedRole?: RelationRole };
export type RelationRemoval = {
  removed: RestorableRelation[];
  promoted: CardRelationKey[];
  prerequisites?: Array<{ id: string; prerequisiteId: string }>;
};

export interface RelationActions {
  addRelatedCard: { input: RelatedCardRequest; output: boolean };
  addMemoryChild: { input: MemoryChildRequest; output: boolean };
  addMemoryPrerequisites: { input: { id: string; targetIds: string[]; role: 'parent' | 'child' }; output: boolean };
  addHighlightMemoryRelation: {
    input: {
      sourceId: string;
      focusId: string;
      targetId: string;
      section: 'question' | 'answer';
      kind: 'related' | 'prerequisite' | 'memory';
      role: 'parent' | 'sibling' | 'child';
    };
    output: boolean;
  };
  moveMemoryChild: {
    input: { id: string; parentId: string };
    output: { previousParentId: string | null; zone: string | null };
  };
  dropMemoryChild: { input: { draggedId: string; targetId: string }; output: MemoryChange[] };
  dropMemoryParent: { input: { draggedId: string; targetId: string }; output: MemoryChange[] };
  relateMemoryCards: { input: MemoryDrop; output: MemoryChange[] };
  restoreMemoryEdges: { input: MemoryChange | { changes: MemoryChange[] }; output: boolean };
  removeCurrentCardRelations: { input: { id: string } | { ids: string[] }; output: RelationRemoval };
  restoreCardRelations: { input: RelationRemoval; output: boolean };
  removeAllCardRelations: { input: { id: string }; output: number };
  removeCardRelation: { input: { id: string; relation: CardRelationKey }; output: boolean };
}

export type RelationRequest = <K extends keyof RelationActions>(
  action: K,
  payload: RelationActions[K]['input'],
) => Promise<RelationActions[K]['output']>;

export type ImageOcclusionSnapshot = ImageOcclusionUndo & { sourceId: string; assetId: string };

export interface ImageOcclusionRequest {
  (action: 'saveImageOcclusion', payload: ImageOcclusionInput): Promise<ImageOcclusionSnapshot>;
  (action: 'undoImageOcclusion', payload: ImageOcclusionSnapshot): Promise<void>;
}

type Move = { id: string; parentId: string | null };
type OrderChange = { id: string; position: number };
type ConvertedRelationBefore = {
  existed: boolean;
  sourceId: string | null;
  anchor: string | null;
  role: RelationRole | null;
};
type ConvertedAnchorUndo = {
  cardId: string;
  oldParentId: string;
  previousSourceId: string | null;
  previousAnchor: string;
  previousRelation: ConvertedRelationBefore;
};
type BatchMove = {
  ids: string[];
  parentId: string | null;
  peerId?: string;
  includeFolders?: boolean;
  allowCardParent?: boolean;
  afterPeer?: boolean;
};
type BatchUndo = {
  previous: Move[];
  expectedParentId: string | null;
  order?: OrderChange[];
  converted?: ConvertedAnchorUndo[];
};
type ParentMove = { dragged: Move; target: Move };
type PositionedMove = Move & { position: number };
type ParentUndo = {
  dragged: PositionedMove;
  target: PositionedMove;
  order: OrderChange[];
  converted?: ConvertedAnchorUndo[];
};
type DirectoryChange = { affectedParents: Array<string | null>; converted?: ConvertedAnchorUndo[] };
type BatchResult = DirectoryChange & { moved: Move[]; order: OrderChange[] };
type DirectAnchor = { from: number; to: number; section: 'question' | 'answer'; sourceRevision: number };
type AnchorState = { sourceId: string | null; anchor: string | null };
type DirectUndo = {
  move?: { action: 'restoreParentMove'; input: ParentUndo } | { action: 'restoreMovedCards'; input: BatchUndo };
  anchor?: { id: string; before: AnchorState; after: AnchorState };
};

export interface DirectoryMoveActions {
  placeDirectCards: {
    input: { ids: string[]; targetId: string; zone: RelationRole; anchor?: DirectAnchor };
    output: DirectoryChange & { undo: DirectUndo | null };
  };
  undoDirectCards: { input: DirectUndo; output: DirectoryChange };
  move: { input: Move; output: DirectoryChange };
  restoreMove: {
    input: Move & { expectedParentId: string | null; converted?: ConvertedAnchorUndo[] };
    output: DirectoryChange;
  };
  moveCards: { input: BatchMove; output: BatchResult };
  restoreMovedCards: { input: BatchUndo; output: DirectoryChange };
  moveAsParent: { input: ParentMove; output: DirectoryChange & { undo: ParentUndo | null } };
  restoreParentMove: { input: ParentUndo; output: DirectoryChange };
}

export type DirectoryMoveRequest = <K extends keyof DirectoryMoveActions>(
  action: K,
  payload: DirectoryMoveActions[K]['input'],
) => Promise<DirectoryMoveActions[K]['output']>;

export interface TrashActions {
  removeSelection: { input: { ids: string[]; roots: string[] }; output: string[] };
  remove: {
    input: { id: string; mode?: 'single' | 'branch' };
    output: { removed: number; parentId: string | null; destinationId: string | null; undo?: unknown };
  };
  undoCreation: {
    input: { id: string };
    output: { removed: number; parentId: string | null; destinationId: string | null };
  };
  trashRestore: {
    input: { id: string };
    output: { restored: number; parentId: string | null; destinationId: string | null; title?: string };
  };
  trashPurge: { input: { id: string }; output: true };
  trashCleanup: { input: { retentionDays?: number } | undefined; output: { purged: number } };
}

export type TrashRequest = <K extends keyof TrashActions>(
  action: K,
  ...args: undefined extends TrashActions[K]['input']
    ? [payload?: TrashActions[K]['input']]
    : [payload: TrashActions[K]['input']]
) => Promise<TrashActions[K]['output']>;

export interface AssetTrashActions {
  assetUsage: {
    input: { limit?: number } | undefined;
    output: {
      count: number;
      bytes: number;
      unused: number;
      unusedBytes: number;
      items: Array<Asset & { usedBy: number }>;
      trashed: number;
      trashedItems: Array<{ id: string; filename: string; mime: string; size: number; trashedAt: string }>;
      dir: string;
    };
  };
  assetTrashList: {
    input: undefined;
    output: Array<{ id: string; filename: string; mime: string; size: number; trashedAt: string }>;
  };
  assetTrashUnused: { input: undefined; output: { moved: number; missing: number; bytes: number } };
  assetRestore: { input: { id: string }; output: boolean };
  assetPurge: { input: { id: string }; output: boolean };
}

export type AssetTrashRequest = <K extends keyof AssetTrashActions>(
  action: K,
  ...args: undefined extends AssetTrashActions[K]['input']
    ? [payload?: AssetTrashActions[K]['input']]
    : [payload: AssetTrashActions[K]['input']]
) => Promise<AssetTrashActions[K]['output']>;

export type { BridgeRequest };
