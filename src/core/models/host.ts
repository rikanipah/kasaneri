import type { ArchiveBridge } from './archives';
/** 定义宿主窗口桥接、附件、多库注册、备份、终端与同步状态契约。 */
import type { LibrarySyncRow } from './sync-controls';

export type { LibraryShare, LibrarySyncRow, ShareCommand, ShareRoute } from './sync-controls';

import type { BridgeRequest } from '../action-contracts';
import type { CardDocuments } from '../attachment-document';
import type { BuildIdentity } from '../build-identity';
import type { Locale } from '../i18n';
import type { TodoOrigin } from '../todo-cycle';
import type { Anchor, HighlightVisibility } from './anchors';
import type { CardPickOptions } from './catalog';
import type { Material, NodeKind } from './nodes';
import type { RestoreChecks } from './restore-checks';

export type CardContent = {
  kind: NodeKind;
  parentId: string | null;
  sourceId: string | null;
  title: string;
  content: string;
  answer: string;
  anchor: Anchor | null;
  position: number;
  priority: number | null;
  /** 旧版本没有刻度标记，校验哈希时不能补写。 */
  priorityScale?: 'ascending-v1';
  todoStart?: { origin: TodoOrigin; due: number; checksum: string };
  /** 另行绑定正文版本的改型凭据，旧版客户端仍可校验原来的正文哈希。 */
  kindTransition?: {
    event: string;
    before: string;
    after: string;
    due: number;
    origin: TodoOrigin;
    reverse: boolean;
    checksum: string;
  };
  todoAdjustment?: {
    event: string;
    digest: string;
    at: number;
    priority: number;
    anchor: number;
    progress: number;
    due: number;
  };
};

export type ContentVersion = {
  id: string;
  nodeId: string;
  parents: string[];
  value: CardContent | null;
  createdAt?: number;
  /** 创建该版本的原设备显示名；旧记录或删除版本可能未知，不伪造。不参与版本 ID。 */
  originDeviceName?: string;
};

export type SettingsSnapshot = {
  key: string;
  value: unknown;
  updatedAt: number;
  deviceId: string;
  valueHash: string;
  ancestors: string[];
};

export type SettingsConflict = {
  key: string;
  choiceKey?: string;
  deckTitle?: string;
  local: SettingsSnapshot;
  remote: SettingsSnapshot;
  peer: string;
  detectedAt: number;
};

export type SettingsReceiveResult = {
  applied: string[];
  conflicts: SettingsConflict[];
  skipped: number;
  rejected: number;
};

export type Asset = {
  id: string;
  filename: string;
  mime: string;
  size: number;
  relativePath: string;
};

export type EditorSlot = 'workspace' | 'browser';

export interface OpenedCardFlags {
  enabled?: boolean;
  reviewEnabled?: boolean;
  pushEnabled?: boolean;
  buried?: boolean;
  buriedReview?: boolean;
  buriedTodo?: boolean;
  hold?: boolean;
  dismissed?: boolean;
  reviewed?: boolean;
  priority?: number | null;
  effectivePriority?: number;
  kind?: 'fsrs' | 'reading';
  dueAt?: number | null;
  readingPosition?: number;
}

export interface OpenedCard {
  note: Material;
  anchors: Array<{ id: string; anchor: Anchor }>;
  highlights: Partial<HighlightVisibility> | null;
  cardSplit: number | null;
  flags: OpenedCardFlags | null;
  /** Schema 47 本地工作区承载的阅读点原始设置值（cardReadingPoints:<id>）。 */
  readingPoints?: unknown;
  /** Schema 47 本机视图位置原始设置值（cardViewState:<id>）。 */
  viewState?: unknown;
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

export interface BackupConfig {
  enabled: boolean;
  folder: string;
  intervalHours: number;
  lastAt: number;
  keepLast: number;
  keepDays?: number;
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
      /** 写入冲突时已核验的对端设备标识；旧记录可能缺失，缺失时不能按需获取对端历史。 */
      peerDeviceId?: string;
      detail?: unknown;
      selectable: boolean;
      sourceMismatch?: boolean;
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

export type PendingCounts = { structure: number; entries: number; waiting: number; listedStructure: number };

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
  choice: SyncConflictChoice | 'keep-deleted' | 'recreate' | 'delete-subtree';
}

export interface SyncConflictHistory {
  content: Array<{ at: number; nodeId: string; choice: string; versionId: string; title: string }>;
  schedule: Array<{ file: string; at: number; peer: string; nodeId: string; reason?: '已被最新选择取代' }>;
}

export type DeviceContact = { deviceId: string; name: string; addresses: string[] };
/** 最近五秒的同步正文平均字节数/秒，未知长度的方向不作估计。 */
export type SyncRates = { down: number | null; up: number | null };
export type DeviceProbe = {
  address: string;
  ok: boolean;
  at: number;
  ms?: number;
  message: string;
  pendingSend?: number;
  pendingApply?: number;
};
export type ForceSyncProgress = {
  sharedId: string;
  stage: string;
  detail?: string;
  done?: number;
  total?: number;
  percent: number;
};
export type PairedDevice = DeviceContact & {
  traffic?: SyncRates;
  probing?: boolean;
  probes?: DeviceProbe[];
  paused: boolean;
  verifiedAt: number;
  lastAddress: string;
};
export type PairRequest = DeviceContact & { receivedAt: number; requestId?: string };
export type OutgoingPairRequest = DeviceContact & { sentAt: number; expiresAt: number };
export type PairNotice = { deviceId: string; name: string; kind: 'rejected' | 'expired'; at: number };
export type DeviceOverview = {
  paired: PairedDevice[];
  discovered: DeviceContact[];
  discovering: boolean;
  requests?: PairRequest[];
  outgoing?: OutgoingPairRequest[];
  notices?: PairNotice[];
};
export type DeviceCommand =
  | { action: 'list' | 'discover' }
  | { action: 'add' | 'edit'; device: DeviceContact }
  | {
      action:
        | 'pause'
        | 'resume'
        | 'remove'
        | 'verify'
        | 'probe'
        | 'accept-request'
        | 'reject-request'
        | 'cancel-request';
      deviceId: string;
    };
/** 运行态差距摘要：未知设备计数为 null，不能折零；总数按各设备并集去重。 */
export type SyncGapDevice = Record<'deviceId', string> &
  Record<'comparable' | 'unknown', boolean> &
  Record<'pendingSend' | 'pendingReceive' | 'pendingApply', number | null>;
export type SyncGapSummary = Record<'sharedId' | 'localIndexId', string> & {
  devices: SyncGapDevice[];
  totals: Record<'pendingSend' | 'pendingReceive' | 'pendingApply' | 'totalUnion', number> &
    Record<'unfinishedDevices' | 'unknownDevices', number>;
};
export interface SyncState {
  configuredPeers?: SyncState['config']['peers'];
  traffic?: SyncRates;
  uptime?: number;
  listening?: boolean;
  paused?: boolean;
  libraries?: LibrarySyncRow[];
  addresses?: Array<{ address: string; kind: string }>;
  port?: number;
  deviceName?: string;
  hasPassphrase?: boolean;
  passphrase?: string;
  logs?: Array<{
    library?: string;
    at: number;
    peer: string;
    ok: boolean;
    pulled: number;
    pushed: number;
    ms: number;
    message: string;
    changed?: boolean;
  }>;
  status: {
    version?: string;
    build?: BuildIdentity | null;
    restoreChecks?: RestoreChecks;
    peerVersions?: Record<string, string>;
    peerBuilds?: Record<string, BuildIdentity>;
    at: number;
    pulled: number;
    pushed: number;
    error: string;
    running?: boolean;
    pendingPush?: boolean;
    pendingCountsKnown?: boolean;
    pendingApplyKnown?: boolean;
    receivedIds?: string[];
    contentPending?: number;
    dirtyContent?: number;
    stagedOps?: number;
    connected?: boolean;
    lastOk?: number;
    lastOkPeer?: string;
    syncStep?: number;
    transfers?: number;
    incomingChecks?: number;
    pendingBytes?: number;
    pendingCount?: number;
    lastCheck?: number;
    conflicts?: number;
    contentConflicts?: number;
    structureConflicts?: number;
    structurePendingEntries?: number;
    pendingCounts?: PendingCounts;
    settingsConflicts?: number;
    pendingItems?: SyncPendingItem[];
    okPeers?: number;
    failedPeers?: number;
    activePeer?: string;
    peers?: Array<{
      name: string;
      address: string;
      ok: boolean;
      at: number;
      message: string;
      received?: number;
      awaiting?: number;
      pulled?: number;
    }>;
    lastCycle?: { pulled: number; pushed: number; ms: number; failed: number };
    gapSummary?: SyncGapSummary;
    failures?: {
      total: number;
      counts: Partial<Record<string, number>>;
      recent: Array<{ at: number; kind: string; peer: string; address: string; message: string }>;
    };
    logs?: Array<{
      library?: string;
      at: number;
      peer: string;
      ok: boolean;
      pulled: number;
      pushed: number;
      ms: number;
      message: string;
      changed?: boolean;
    }>;
  };
  config: {
    enabled: boolean;
    startEnabled: boolean;
    port: number;
    peers: Array<{ name: string; address: string; paused?: boolean }>;
  };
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

export type ClearRatingGroup = { cardId: string; title: string; count: number; canKeep: boolean; token: string };
export type ClearRatingChoice = { cardId: string; token: string; choice: 'keep' | 'discard' };

import type { LibraryBridge, ReadingPointBridge, SyncBackupBridge } from './host-bridge';
import type { LibraryManagement } from './library-manager';
export interface ReadingBridge
  extends LibraryManagement,
    ArchiveBridge,
    LibraryBridge,
    ReadingPointBridge,
    SyncBackupBridge {
  syncClearRatings(): Promise<ClearRatingGroup[]>;
  syncChooseRatings(input: ClearRatingChoice): Promise<boolean>;
  request: BridgeRequest;
  uiStateGet(key: string): Promise<unknown>;
  uiStateSet(key: string, value: unknown): Promise<void>;
  getLanguage(): Promise<Locale>;
  setLanguage(value: Locale): Promise<void>;
  importFiles(files: File[]): Promise<Asset[]>;
  saveTable(format: 'md' | 'html', text: string): Promise<boolean>;
  importWebImage(source: string): Promise<Asset[]>;
  mediaUrl(id: string): string;
  windowAction(action: 'minimize' | 'maximize' | 'close' | 'new'): void;
  editAction(action: 'cut' | 'copy' | 'paste'): void;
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
  openSyncWindow(): Promise<void>;
  onSyncSettings(callback: (target?: 'libraries') => void): void;
  openReviewWindow(deckId?: string | null): Promise<boolean>;
  openSystemWindow(folderId?: string | null): Promise<boolean>;
  focusTodoCard(cardId?: string | null): Promise<boolean>;
  onFocusTodoCard(callback: (cardId: string) => void): void;
  onZoneActivate(callback: (target: ZoneActivation) => void): void;
  closeCardWindow(): void;
  onCloseRequested(callback: () => void): void;
  onExportParameters(
    callback: (options: {
      message: string;
      detail: string;
      checkboxLabel: string;
      checkboxChecked: boolean;
    }) => Promise<boolean | null>,
  ): void;
  onSwitchSave(
    callback: (token: string, phase: 'save' | 'verify' | 'cancel', allowPreferences: boolean) => Promise<boolean>,
  ): void;
  onCardMoveSave(callback: (token: string, cards: string[] | null) => Promise<boolean>): void;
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
}

declare global {
  interface Window {
    reading: ReadingBridge;
  }
}
