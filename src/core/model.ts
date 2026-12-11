/** 定义跨进程请求、卡片、排程和界面快照的数据契约。 */
import type { BridgeRequest } from './action-contracts';
export type { ActionName, BridgeRequest, CoreActionContracts } from './action-contracts';
import type { Locale } from './i18n';
import type { AttachmentDocument, CardDocuments } from './attachment-document';
import type { ContentVersion } from '../sync/content-versions';

export type NodeKind = 'folder' | 'topic' | 'material' | 'cloze';
export type ZoneKind = 'review' | 'system';
export interface ZoneContainerRemoval {
  containers: Array<{ id: string; parentId: string | null; title: string; position: number }>;
  cards: Array<{ id: string; containerId: string; position: number | null; parentCardId?: string | null }>;
  deckSettings: Array<{ folderId: string; overrides: string; updatedAt: number }>;
}

export const DEFAULT_REVIEW_DECK_ID = 'review-deck:default';
export const DEFAULT_SYSTEM_FOLDER_ID = 'system-folder:default';

export function isReviewDeckId(id: string): boolean {
  return id.startsWith('review-deck:');
}

export function isSystemFolderId(id: string): boolean {
  return id.startsWith('system-folder:');
}

export type HighlightKey = 'extract' | 'cloze' | 'topic' | 'related' | 'prerequisite';
export type HighlightVisibility = Record<HighlightKey, boolean>;

export interface Anchor {
  quote: string;

  stamp?: string;

  ranges?: Array<{ start: number; end: number }>;
  prefix: string;
  suffix: string;
  start?: number;
  section?: 'question' | 'answer';
  highlight?: HighlightKey;

  nodeId?: string;
}

export interface ConvertHighlightInput {
  sourceId: string;
  targetId: string;
  section: 'question' | 'answer';
  revision: number;
  relation: 'parent' | 'sibling' | 'child';
  directed: boolean;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  folderId: string | null;
  priority: number | null;
  sourceId: string | null;
  kind: NodeKind;
  title: string;
  position: number;
  hasChildren: boolean;
}

export interface Material extends TreeNode {
  content: string;
  answer: string;
  documents?: CardDocuments;
  anchor: Anchor | null;
  revision: number;

  metadata?: Record<string, unknown>;
}

export interface NodeInput {
  id: string;
  parentId: string | null;
  sourceId: string | null;
  kind: NodeKind;
  title: string;
  content: string;
  answer: string;
  anchor: Anchor | null;
  position: number;
  metadata?: Record<string, unknown>;
  folderId?: string | null;
  priority?: number | null;
}

export interface DirectoryBranch {
  parentId: string | null;
  items: TreeNode[];
}

export interface ChildrenPage {
  items: TreeNode[];
  cursor: { position: number; id: string } | null;
}

export type AnchorRangeUpdate = {
  id: string;
  section?: Anchor['section'];
  directed?: boolean | 'prerequisite';
  ranges: NonNullable<Anchor['ranges']>;
  expected?: NonNullable<Anchor['ranges']>;
};

export interface SaveInput {
  id: string;
  revision: number;
  content: string;
  answer: string;
  documents?: CardDocuments;

  anchors?: AnchorRangeUpdate[];
}

export type RelationRole = 'parent' | 'child' | 'sibling';
export type MemoryBranch = 'memory' | 'prerequisite' | 'related';

export type CardRelationKind = 'memory' | 'related' | 'sibling';
export interface CardRelationKey {
  parentId: string;
  childId: string;
  kind: CardRelationKind;
}

export interface DirectedHighlightInput {
  sourceId: string;
  targetId: string;
  from: number;
  to: number;
  section: 'question' | 'answer';
  revision: number;
  relation?: RelationRole;
  prerequisite?: 'parent' | 'child' | true;
}
export interface HighlightPasteInput {
  childId: string;
  sourceId: string;
  sourceSection: 'question' | 'answer';
  targetId: string;
  targetRevision: number;
  section: 'question' | 'answer';
  from: number;
  to: number;
  document: AttachmentDocument;
  expectedDocument: AttachmentDocument;
}

export interface HighlightAnchorChange {
  id: string;
  before: string;
  after: string | null;
}

export interface HighlightPasteUndo {
  childId: string;
  sourceId: string;
  previousParentId: string | null;
  previousAnchor: Anchor;
  targetId: string;
  section: 'question' | 'answer';
  before: AttachmentDocument;
  after: AttachmentDocument;
  anchor: Anchor;
  changes: HighlightAnchorChange[];
  directedChanges: HighlightAnchorChange[];
}

export interface HighlightPasteResult {
  revision: number;
  document: AttachmentDocument;
  undo: HighlightPasteUndo;
}

export interface CardRelation extends CardRelationKey {
  title: string;
}
export interface CardRelationCandidate {
  id: string;
  path: string;
}
export interface MemoryTreeLink {
  id: string;
  title: string;
  kind: Exclude<NodeKind, 'folder'>;
}
export interface MemoryTreeCard {
  id: string;
  title: string;
  kind: Exclude<NodeKind, 'folder'>;
  onPath: boolean;
  children: string[];
  memoryChildren: string[];
  related: MemoryTreeLink[];
}

export interface MemoryTreeRowItem {
  key: string;
  id: string;
  title: string;
  kind: Exclude<NodeKind, 'folder'>;
  role: 'parent' | 'current' | 'sibling' | 'child' | 'related' | 'branch';
  depth: number;

  parentId?: string;
  relatedRole?: RelationRole;
  prerequisiteRole?: 'parent' | 'child';
  prerequisiteDirection?: 'requires' | 'requiredBy';
  prerequisiteMastered?: boolean;

  arrow: boolean;

  relation: CardRelationKey | null;
}

export interface MemoryTreeSnapshot {
  roots: string[];
  cards: MemoryTreeCard[];
  rows: MemoryTreeRowItem[];
  prerequisites: string[];
}

export type DependencyOverride = 'require' | 'ignore' | null;
export interface PrerequisiteEntry {
  id: string;
  title: string;
  mode: DependencyOverride;
  mastered: boolean;
  blocked: boolean;
}
export interface PrerequisiteState {
  blocked: boolean;
  cards: PrerequisiteEntry[];
}
export interface PrerequisiteChange {
  id: string;
  prerequisiteId: string;
  mode: DependencyOverride;
  expected: DependencyOverride;
}

export interface AgainChildSelection {
  id: string;
  revision: number;
}
export interface AgainChildCandidate extends AgainChildSelection {
  title: string;
  dueAt: number;
}

export interface CreateInput {
  parentId: string | null;
  kind: NodeKind;
  title?: string;

  content?: string;
  answer?: string;
  documents?: CardDocuments;
  from?: number;
  to?: number;
  section?: 'question' | 'answer';
  revision?: number;

  sourceId?: string;
  prerequisite?: 'parent' | 'child';
  wrapId?: string;
}

export interface Asset {
  id: string;
  filename: string;
  mime: string;
  size: number;
  relativePath: string;
}

export interface FolderCounts {
  new: number;
  learning: number;
  review: number;
  readingDue: number;
  fsrsDue: number;
}
export interface StudyItem {
  id: string;
  token: string;
  kind: 'reading' | 'fsrs';
  isTest: boolean;
  title: string;
  state: 'new' | 'learning' | 'review';
  priority: number;
  revision: number;
  preview: Array<{ rating: 1 | 2 | 3 | 4; dueAt: number; days?: number }>;
  pushPreview?: { read: number; later: number; readDays?: number; laterDays?: number };
}
export interface StudySnapshot {
  sessionId: string;
  folderId: string | null;
  folderTitle: string;
  mode: 'cards' | 'reading';
  item: StudyItem | null;
  completed: number;
  canUndo: boolean;
  nextDueAt: number | null;

  pauseUndoStale?: boolean;
  postponed: number;
  counts: { new: number; learning: number; review: number; readingDue: number };
}
export interface FolderInfo {
  id: string;
  title: string;
  parentId: string | null;
}
export interface DeckConfiguration {
  folderId: string;
  title: string;
  path: string;
  inheritedFrom: string;
  overrides: Partial<import('./settings').ReviewSettings> | null;
  inherited: import('./settings').ReviewSettings;
  effective: import('./settings').ReviewSettings;
}

export type EditorSlot = 'workspace' | 'browser';

export interface OpenedCard {
  note: Material;
  anchors: Array<{ id: string; anchor: Anchor }>;

  highlights: Partial<HighlightVisibility> | null;

  cardSplit: number | null;

  flags: Record<string, unknown> | null;
}

export interface CardSavedBroadcast {
  id: string;
  revision: number;
  content: string;
  answer: string;
  documents?: CardDocuments;

  kind?: NodeKind;
}

export type ZoneActivation = { deckId?: string; folderId?: string; cardId?: string };

export interface LibraryEntry {
  id: string;
  name: string;
  path?: string;
  syncEnabled?: boolean;
  createdAt: string;
}

export interface LibraryRegistry {
  activeId: string;
  libraries: LibraryEntry[];
}

export interface ReadingBridge {
  request: BridgeRequest;

  uiStateGet(key: string): Promise<unknown>;
  uiStateSet(key: string, value: unknown): Promise<void>;
  getLanguage(): Promise<Locale>;
  setLanguage(value: Locale): Promise<void>;
  importFiles(files: File[]): Promise<Asset[]>;
  importWebImage(source: string): Promise<Asset[]>;
  mediaUrl(id: string): string;
  windowAction(action: 'minimize' | 'maximize' | 'close' | 'new'): void;
  platform: NodeJS.Platform;

  openCardWindow(id: string): Promise<boolean>;

  openBrowserWindow(status?: 'conflict', cardId?: string | null, zone?: 'main' | 'review' | 'system'): Promise<boolean>;
  pickCard(options: CardPickOptions & { multiple: true }): Promise<string[] | null>;
  pickCard(options: CardPickOptions & { multiple?: false }): Promise<string | null>;
  cardPickerOptions(): Promise<CardPickOptions | null>;
  finishCardSelection(selection: string | string[] | null): Promise<boolean>;
  openAddCardWindow(reviewDeckId?: string | null): Promise<boolean>;
  openStatisticsWindow(folderId?: string | null, tab?: 'review' | 'reading'): Promise<boolean>;
  openGraphWindow(options?: {
    scope?: 'global' | 'local';
    centerId?: string | null;
    folderId?: string | null;
  }): Promise<boolean>;
  openReviewWindow(deckId?: string | null): Promise<boolean>;
  openSystemWindow(folderId?: string | null): Promise<boolean>;
  focusTodoCard(cardId?: string | null): Promise<boolean>;
  onFocusTodoCard(callback: (cardId: string) => void): void;
  onZoneActivate(callback: (target: ZoneActivation) => void): void;

  closeCardWindow(): void;
  onCloseRequested(callback: () => void): void;
  onStorageError(callback: (message: string) => void): void;
  confirmClose(): void;

  readEditorCard(slot: EditorSlot, id: string, light?: boolean): Promise<OpenedCard | null>;
  setEditorCard(slot: EditorSlot, id: string | null): void;
  onNodeRenamed(callback: (id: string, title: string) => void): void;
  onDirectoryMoved(callback: (parentIds: Array<string | null>) => void): void;
  onNodeRemoved(callback: (parentId: string | null, destinationId: string | null) => void): void;

  onCardSaved(callback: (saved: CardSavedBroadcast) => void): void;
  onAssetTrashChanged(callback: () => void): () => void;
  onStudyChanged(callback: (settings: boolean, relationsChanged?: boolean, zonesChanged?: boolean) => void): void;
  onSyncedContent(callback: (applied: boolean, parentId?: string | null, nodeId?: string | null) => void): void;

  launch(request: LaunchRequest): Promise<LaunchResult>;

  terminalNew(request: TerminalRequest): Promise<{ id: string; pid: number }>;
  terminalInput(id: string, data: string): void;
  terminalResize(id: string, cols: number, rows: number): void;
  terminalKill(id: string): void;
  onTerminalData(callback: (event: { id: string; data: string }) => void): void;
  onTerminalExit(callback: (event: { id: string }) => void): void;

  exportSnapshot(target?: string): Promise<{ ok: boolean; cancelled?: boolean; path?: string }>;
  importSnapshot(source?: string): Promise<{ ok: boolean; cancelled?: boolean }>;
  librariesList(): Promise<LibraryRegistry>;
  librariesCreate(
    name: string,
    customPath?: string,
  ): Promise<{ registry: LibraryRegistry; created: LibraryEntry; cancelled?: boolean }>;
  librariesOpenFolder(
    folderPath?: string,
  ): Promise<{ ok: boolean; cancelled?: boolean; registry?: LibraryRegistry; entry?: LibraryEntry }>;
  librariesRename(id: string, name: string): Promise<{ registry: LibraryRegistry; entry: LibraryEntry }>;
  librariesSetSync(id: string, enabled: boolean): Promise<{ registry: LibraryRegistry; entry: LibraryEntry }>;
  librariesRemove(id: string): Promise<LibraryRegistry>;
  librariesSwitch(id: string): Promise<LibraryRegistry>;
  librariesExport(target?: string): Promise<{ ok: boolean; cancelled?: boolean; path?: string }>;
  librariesExportToLibrary(targetLibraryId: string): Promise<{
    ok: boolean;
    targetName: string;
    report: { folderId: string; folderTitle: string; cards: number; folders: number; assets: number; reviews: number };
  }>;
  librariesExportCards(options: {
    ids: string[];
    mode: 'keep' | 'move';
    target: 'file' | 'library';
    targetLibraryId?: string;
    targetPath?: string;
  }): Promise<{
    ok: boolean;
    cancelled?: boolean;
    path?: string;
    targetName?: string;
    cards?: number;
    folders?: number;
    assets?: number;
    reviews?: number;
    removed?: number;
  }>;
  librariesImportNew(
    source?: string,
  ): Promise<{ ok: boolean; cancelled?: boolean; registry?: LibraryRegistry; created?: LibraryEntry }>;
  librariesImportMerge(source?: string): Promise<{
    ok: boolean;
    cancelled?: boolean;
    report?: { folderId: string; folderTitle: string; cards: number; folders: number; assets: number; reviews: number };
  }>;

  syncConfigure(config: Partial<SyncState['config']> & { passphrase?: string; name?: string }): Promise<SyncState>;
  syncNow(): Promise<SyncState>;
  syncFullContent(): Promise<SyncState & { prepared?: { queued: number; captured: number } }>;
  syncStatus(light?: boolean): Promise<SyncState>;
  syncTestPeer(address: string): Promise<{ ok: boolean; message: string }>;
  syncConflicts(): Promise<{ count: number; items: SyncConflictItem[] }>;

  syncConflictHistory(): Promise<SyncConflictHistory>;
  syncResolveConflict(file: string, choice: SyncConflictChoice): Promise<SyncConflictResolution>;
  syncChooseContent(nodeId: string, heads: string[], selected: string): Promise<{ status: string; reason?: string }>;

  syncDiscardContent(nodeId: string): Promise<{ status: string; reason?: string }>;
  syncResolveStructure(input: SyncStructureResolutionInput): Promise<{ status: string; reason?: string }>;
  syncSettingsConflicts(): Promise<import('../settings/sync').SettingsConflict[]>;
  syncResolveSettingsConflict(
    key: string,
    choice: 'local' | 'remote',
  ): Promise<import('../settings/sync').SettingsSnapshot>;

  backupStatus(): Promise<BackupState>;
  backupConfigure(config: Partial<BackupConfig>): Promise<BackupState>;
  backupChooseFolder(): Promise<BackupState>;
  backupNow(): Promise<BackupState & { result: { ok: boolean; path?: string; error?: string; pruned?: number } }>;
}

export interface BackupConfig {
  enabled: boolean;
  folder: string;
  intervalHours: number;
  lastAt: number;
  keepLast: number;
}
export interface BackupState {
  config: BackupConfig;
  status: { at: number; error: string; path: string; pruned?: number };
}

export type SyncConflictChoice = 'local' | 'incoming';
export interface SyncConflictResolution {
  choice: SyncConflictChoice;
  at: number;
  operationId: string;
}
export type SyncConflictItem =
  | {
      kind: 'schedule';
      file: string;
      nodeId: string;
      at: number;
      peer: string;
      detail?: unknown;
      selectable: boolean;
      resolution?: SyncConflictResolution | null;
      dispute?: unknown;
    }
  | {
      kind: 'content';
      nodeId: string;
      localVersionId: string | null;
      versions: ContentVersion[];
    }
  | SyncStructureConflict;
export interface SyncStructureNodeRef {
  id: string;
  title: string;
  kind?: NodeKind;
}
export interface SyncStructurePreview {
  local: {
    ancestors: SyncStructureNodeRef[];
    node: SyncStructureNodeRef | null;
    children: SyncStructureNodeRef[];
  };
  incoming: {
    action: 'delete' | 'update';
    node: SyncStructureNodeRef | null;
    targetAncestors: SyncStructureNodeRef[];
    targetParentId: string | null;
  };
  promotePreview?: {
    destinations: Array<{ target: SyncStructureNodeRef | null; children: SyncStructureNodeRef[] }>;
  };
}
export interface SyncStructureConflict extends SyncPendingItem {
  kind: 'structure';
  reason: 'children' | 'cycle' | 'structure' | 'restore';
  headId: string;
  canKeepLocal: boolean;
  preview?: SyncStructurePreview;
}
export interface SyncStructureResolutionInput {
  nodeId: string;
  headId: string;
  childIds: string[];
  choice: SyncConflictChoice | 'keep-deleted' | 'recreate';
}

export interface SyncConflictHistory {
  content: Array<{ at: number; nodeId: string; choice: string; versionId: string; title: string }>;
  schedule: Array<{ file: string; at: number; peer: string; nodeId: string }>;
}
export interface SyncPendingItem {
  nodeId: string;
  reason: string;
  title: string;
  ids: string[];
  blockingCards?: Array<{ id: string; title: string }>;
}

export interface SyncState {
  addresses?: Array<{ address: string; kind: string }>;
  port?: number;

  deviceName?: string;
  hasPassphrase?: boolean;
  logs?: Array<{ at: number; peer: string; ok: boolean; pulled: number; pushed: number; ms: number; message: string }>;
  status: {
    version?: string;
    build?: import('./build-identity').BuildIdentity | null;
    peerVersions?: Record<string, string>;
    peerBuilds?: Record<string, import('./build-identity').BuildIdentity>;
    at: number;
    pulled: number;
    pushed: number;
    error: string;
    running?: boolean;
    pendingPush?: boolean;
    connected?: boolean;
    lastOk?: number;
    lastCheck?: number;
    conflicts?: number;
    contentConflicts?: number;
    settingsConflicts?: number;
    pendingItems?: SyncPendingItem[];

    okPeers?: number;
    failedPeers?: number;

    activePeer?: string;

    peers?: Array<{ name: string; address: string; ok: boolean; at: number; message: string }>;
    lastCycle?: { pulled: number; pushed: number; ms: number; failed: number };

    failures?: {
      total: number;
      counts: Partial<Record<string, number>>;
      recent: Array<{ at: number; kind: string; peer: string; address: string; message: string }>;
    };
    logs?: Array<{
      at: number;
      peer: string;
      ok: boolean;
      pulled: number;
      pushed: number;
      ms: number;
      message: string;
    }>;
  };
  config: { enabled: boolean; startEnabled: boolean; port: number; peers: Array<{ name: string; address: string }> };
  deviceId: string;
  librarySyncEnabled?: boolean;
  settingsConflicts?: number;
}

export interface TerminalRequest {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: 'cmd' | 'powershell' | 'pwsh' | 'bash';
}

export interface LaunchRequest {
  command: string;
  args?: string[];
  cwd?: string;
}
export interface LaunchResult {
  ok: boolean;
  pid?: number;
}

export interface OptimizeRequest {
  folderId: string | null;
  modelVersion: 'FSRS-6' | 'FSRS-7';
  enableShortTerm: boolean;
  currentWeights: number[] | null;
  evaluate?: boolean;
}
export interface OptimizeResult {
  trainingItemCount: number;
  weights: number[];
  reviewCount: number;
  cardCount: number;
  durationMs: number;
  evaluation: { logLoss: number; rmseBins: number } | null;
  currentEvaluation: { logLoss: number; rmseBins: number } | null;
}

export type CatalogState = 'new' | 'learning' | 'review' | 'hold' | 'buried' | 'suspended' | 'empty' | 'push' | 'leech';
export type CatalogStatus = CatalogState | 'due' | 'conflict';
export interface CardPickOptions {
  sourceId: string;
  kind: 'related' | 'memory';
  scope: 'all' | 'parent' | 'child' | 'sibling';
  multiple?: boolean;
  cardKind?: 'topic' | 'material' | 'cloze';
}
export interface CatalogQuery {
  pick?: CardPickOptions;
  nodeIds?: string[];
  query?: string;
  folderId?: string | null;
  kind?: 'all' | 'topic' | 'material' | 'cloze';
  status?: 'all' | CatalogStatus;
  conflictIds?: string[];

  kinds?: NodeKind[];
  statuses?: CatalogStatus[];
  sort?: 'created' | 'updated' | 'title' | 'due' | 'kind' | 'folder' | 'state' | 'reps';
  direction?: 'asc' | 'desc';
  offset?: number;
  limit?: number;
  /** 深翻页定位游标：携带上一页返回的 `nextCursor` 时按索引直接续读，无需 `OFFSET`。 */
  cursor?: CatalogCursor | null;

  countTotal?: boolean;
}
export interface CatalogCursor {
  sortValue: string | number | null;
  id: string;
}
export interface CatalogRow {
  id: string;
  title: string;
  kind: NodeKind;
  folderId: string | null;
  folderTitle: string | null;
  deletedAt: string | null;
  state: CatalogState;
  dueAt: number | null;
  reps: number;
  createdAt: string;
  updatedAt: string;
  reviewEnabled: boolean;
  pushEnabled: boolean;
  reviewReady: boolean;
}
export interface CatalogTreeNode extends TreeNode {
  deletedAt: string | null;
  reviewEnabled: boolean;
  pushEnabled: boolean;
  reviewReady: boolean;
}
export interface CatalogTreeBranch {
  parentId: string | null;
  items: CatalogTreeNode[];
}
export interface CatalogPage {
  items: CatalogRow[];
  total: number;
  offset: number;
  limit: number;
  /** 复杂筛选条件命中数超过计数上限时，`total` 只是封顶值。 */
  totalCapped?: boolean;
  /** 顺序续读下一段的定位游标；排序键不支持索引定位时为 `null`。 */
  nextCursor?: CatalogCursor | null;
}

declare global {
  interface Window {
    reading: ReadingBridge;
  }
}
