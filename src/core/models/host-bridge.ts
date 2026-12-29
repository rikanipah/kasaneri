/** 资料库、同步与备份相关主进程桥接接口定义。 */
import type {
  BackupState,
  SettingsConflict,
  SettingsSnapshot,
  SyncConflictChoice,
  SyncConflictHistory,
  SyncConflictItem,
  SyncConflictResolution,
  SyncState,
  SyncStructureResolutionInput,
} from './host';
import type { LibraryEntry, LibraryRegistry } from './library-manager';
import type { CardInfoHistoryRow } from './analytics';
import type { PointPage, PointPageCursor } from './point-issues';

export interface AnkiImportResult {
  cards: number;
  skippedCards?: number;
  decks: number;
  history: number;
  media: number;
  missingMedia: string[];
}

export interface MarkdownImportResult {
  folders: number;
  cards: number;
  skippedCards: number;
  media: number;
  missingMedia: string[];
}

export interface ReadingPointBridge {
  /** 同步按共享 Rust 重名规则解析阅读点名称（同卡内已有名称，改名由调用方排除自身）。 */
  readingPointName(desired: string, existing: readonly string[]): string;
}

export interface LibraryBridge {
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
  librariesPreview(id: string, name: string): Promise<void>;
  librariesRename(id: string, name: string): Promise<{ registry: LibraryRegistry; entry: LibraryEntry }>;
  librariesSetSync(id: string, enabled: boolean): Promise<{ registry: LibraryRegistry; entry: LibraryEntry }>;
  librariesRemove(id: string, mode: 'detach' | 'delete', sharedId: string, path?: string): Promise<LibraryRegistry>;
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
    legacy?: boolean,
  ): Promise<{ ok: boolean; cancelled?: boolean; registry?: LibraryRegistry; created?: LibraryEntry }>;
  librariesImportMerge(source?: string): Promise<{
    ok: boolean;
    cancelled?: boolean;
    report?: { folderId: string; folderTitle: string; cards: number; folders: number; assets: number; reviews: number };
  }>;
}

export interface SyncBackupBridge {
  syncConfigure(
    config: Partial<SyncState['config']> & {
      expectedPeers?: SyncState['config']['peers'];
      passphrase?: string;
      name?: string;
    },
  ): Promise<SyncState>;
  syncNow(): Promise<SyncState>;
  syncFullContent(): Promise<SyncState & { prepared?: { queued: number; captured: number } }>;
  syncStatus(light?: boolean): Promise<SyncState>;
  syncTestPeer(address: string): Promise<{ ok: boolean; message: string }>;
  syncConflicts(): Promise<{
    count: number;
    items: SyncConflictItem[];
    counts?: { schedule: number; content: number; structure: number };
  }>;
  syncPointIssues(after: PointPageCursor | null): Promise<PointPage>;
  syncConflictHistory(): Promise<SyncConflictHistory>;
  /** 按已保存的排程冲突文件名只读获取对端当前学习历史的一页（只含 history/total）。 */
  syncPeerCardHistory(input: {
    file: string;
    offset: number;
  }): Promise<{ history: CardInfoHistoryRow[]; total: number }>;
  syncResolveConflict(file: string, choice: SyncConflictChoice): Promise<SyncConflictResolution>;
  syncChooseContent(nodeId: string, heads: string[], selected: string): Promise<{ status: string; reason?: string }>;
  syncDiscardContent(nodeId: string, heads?: string[]): Promise<{ status: string; reason?: string }>;
  syncResolveStructure(input: SyncStructureResolutionInput): Promise<{ status: string; reason?: string }>;
  syncSettingsConflicts(): Promise<SettingsConflict[]>;
  syncSettingsConflicts(summary: true): Promise<{ items: SettingsConflict[]; count: number }>;
  syncResolveSettingsConflict(key: string, choice: 'local' | 'remote'): Promise<SettingsSnapshot>;
  backupStatus(): Promise<BackupState>;
  backupChooseFolder(): Promise<BackupState>;
  backupNow(
    taskId?: string,
  ): Promise<
    BackupState & { result: { ok: boolean; cancelled?: boolean; path?: string; error?: string; pruned?: number } }
  >;
  onImportCommit(callback: (taskId: string) => void): () => void;
  cancelBrowserBatch(): Promise<boolean>;
  cancelTraining(): Promise<boolean>;
  cancelFileImport(taskId: string): Promise<boolean>;
  backupCancel(taskId: string): Promise<boolean>;
  onBackupPhase(callback: (taskId: string, phase: 'copy' | 'pack' | 'publish') => void): () => void;
}
