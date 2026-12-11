/** 定义宿主窗口桥接、附件、多库注册、备份、终端与同步状态契约。 */
import type { ContentVersion } from '../../sync/content-sync';
import type { SettingsConflict, SettingsSnapshot } from '../../settings/sync';
import type { BridgeRequest } from '../action-contracts';
import type { CardDocuments } from '../attachment-document';
import type { BuildIdentity } from '../build-identity';
import type { Locale } from '../i18n';
import type { Anchor, HighlightVisibility } from './anchors';
import type { CardPickOptions } from './catalog';
import type { Material, NodeKind } from './nodes';

export interface Asset {
  id: string;
  filename: string;
  mime: string;
  size: number;
  relativePath: string;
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

export interface SyncPendingItem {
  nodeId: string;
  reason: string;
  title: string;
  ids: string[];
  blockingCards?: Array<{ id: string; title: string }>;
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

export interface SyncState {
  addresses?: Array<{ address: string; kind: string }>;
  port?: number;
  deviceName?: string;
  hasPassphrase?: boolean;
  logs?: Array<{ at: number; peer: string; ok: boolean; pulled: number; pushed: number; ms: number; message: string }>;
  status: {
    version?: string;
    build?: BuildIdentity | null;
    peerVersions?: Record<string, string>;
    peerBuilds?: Record<string, BuildIdentity>;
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
  syncSettingsConflicts(): Promise<SettingsConflict[]>;
  syncResolveSettingsConflict(key: string, choice: 'local' | 'remote'): Promise<SettingsSnapshot>;
  backupStatus(): Promise<BackupState>;
  backupConfigure(config: Partial<BackupConfig>): Promise<BackupState>;
  backupChooseFolder(): Promise<BackupState>;
  backupNow(): Promise<BackupState & { result: { ok: boolean; path?: string; error?: string; pruned?: number } }>;
}

declare global {
  interface Window {
    reading: ReadingBridge;
  }
}
