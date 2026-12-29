/** 领域层对 SQLite 仓储门面的抽象端口契约，实现依赖倒置（零 data 层反向引用）。 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { SettingsConflict, SettingsReceiveResult, SettingsSnapshot } from './host';
import type { Asset } from './host';
import type { Anchor, HighlightVisibility } from './anchors';
import type { CatalogTreeNode } from './catalog';
import type { ChildrenPage, Material, NodeInput, NodeKind, SaveInput, TreeNode, ZoneKind } from './nodes';
import type { StudySettings } from '../settings';

export type ReadingStateRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
  buried_until: number;
  reading_position: number;
  revision: number;
};

export type ReadingQueueCandidateRow = {
  id: string;
  folder_id: string | null;
  parent_id?: string | null;
  priority?: number | null;
  position?: number | null;
  due_at: number;
  interval_ms: number | null;
  kind?: string;
  paused?: number;
  created?: string;
  pending?: number;
  action?: string | null;
  sort_days?: number;
  algorithm_due?: number;
};

export type ReadingAncestorRow = {
  id: string;
  parent_id: string | null;
  priority: number | null;
  position?: number;
};

/** event 指向实际查到的排程事件。stop 是旧停推，复习暂停转待办由待办初值的 paused 标记。 */
export type HoldEvidence =
  | { status: 'review'; event: string }
  | { status: 'todo'; event: string }
  | { status: 'disabled'; event: string }
  | { status: 'stop'; event: string }
  | { status: 'invalid'; event: string }
  // 旧完成记录可仅由阅读日志证明，缺失及冲突也可能在找到排程事件前判定。
  | { status: 'completed'; event?: string }
  | { status: 'conflict'; event?: string }
  | { status: 'missing'; event?: string };

/** 命中与留存标签由 SQLite 返回，子项存在性由过滤树组装时确定。 */
export type CatalogTreeRow = Omit<CatalogTreeNode, 'hold' | 'hasChildren'> & { hold: 0 | 1; matched: 0 | 1 };

export interface Repository {
  readonly ascendingTodoPriority: boolean;
  readonly dataDir: string;
  readonly trashDir: string;
  readonly db: DatabaseSync;
  query(sql: string): StatementSync;
  transaction<T>(fn: () => T): T;
  flushFtsDirty(limit?: number): number;
  getSetting(key: string): unknown;
  setSetting(key: string, value: unknown): void;
  getNode(id: string, includeDeleted?: boolean): Material | null;
  getNodeForEditor(id: string): Material | null;
  children(input: {
    parentId?: string | null;
    cursor?: { position: number; id: string } | null;
    limit?: number;
    types?: string[];
  }): ChildrenPage;
  folders(): Array<{ id: string; title: string; parentId: string | null }>;
  resetStudyForKindChange(id: string): void;
  remove(id: string, mode?: 'single' | 'branch'): unknown;
  clearFolder(id: string): { cleared: number; deletedAt: number | null };
  path(id: string): TreeNode[];
  anchors(id: string): Array<{ id: string; anchor: Anchor }>;
  save(input: SaveInput): { revision: number };
  writeSyncedNode(node: NodeInput, current: Material | null, restore?: boolean): void;
  removeSyncedNode(node: Material): void;
  ensureDefaultFolder(exclude?: string): string;
  reviewDecks(): Array<{ id: string; title: string; parentId: string | null }>;
  getAsset(id: string): Asset | null;
  localSettingsDeviceId(preferred?: string): string;
  recordSyncedSettingChanges(prev: StudySettings, next: StudySettings, now?: number, deviceId?: string): void;
  exportSyncedSettings(deviceId?: string): SettingsSnapshot[];
  receiveSyncedSettings(incoming: unknown[], peer?: string, deviceId?: string): SettingsReceiveResult;
  listSettingsConflicts(): SettingsConflict[];
  resolveSettingsConflict(key: string, choice: 'local' | 'remote', now?: number, deviceId?: string): SettingsSnapshot;
  readonly zones: {
    moveCards(zone: ZoneKind, ids: string[], targetId: string, parentCardId?: string | null): unknown;
    listContainers(zone: ZoneKind): Array<{ id: string; title: string; parentId: string | null }>;
  };
  readonly reading: {
    laterCount(id: string): number;
    holdEvidence(id: string, held: boolean): HoldEvidence;
    lastTodoEvent(id: string, at: number): { event_id: string; after_state: string } | undefined;
    readingLoads(id: string, start: number, end: number): Iterable<{ due: number; count: number }>;
    retimeTodo(id: string, due: number, interval: number): void;
    applyReadingProgress(input: {
      nodeId: string;
      dueAt: number;
      interval: number;
      reps: number;
      now: number;
      enabled: number;
    }): ReadingStateRow | undefined;
    insertReadingLog(input: {
      eventId: string;
      nodeId: string;
      now: number;
      action: string;
      beforeJson: string;
      afterJson: string;
    }): void;
    clearBuriedState(nodeId: string): void;
    updateReadingPosition(nodeId: string, position: number): number;
    hasAbsolutePriorityNodes(): boolean;
    iterateQueueWithAbsPriority(folderId: string | null, now: number): Iterable<ReadingQueueCandidateRow>;
    iterateQueueSimple(folderId: string | null, now: number): Iterable<ReadingQueueCandidateRow>;
    iterateQueueByPriority(folderId: string | null, now: number): Iterable<ReadingQueueCandidateRow>;
    queryNodeParentPriorityPositions(ids: string[]): ReadingAncestorRow[];
    queryNodeAncestors(ids: string[]): ReadingAncestorRow[];
    getNodeParentPriority(id: string): ReadingAncestorRow | undefined;
    recordPriorityChange(
      id: string,
      before: number | null,
      after: number | null,
      now: number,
      eventId: string,
      undo: boolean,
      restore?: string,
    ): void;
    isPendingExcerptGrade(nodeId: string): boolean;
    clearPendingExcerptGrade(nodeId: string): void;
    applyDirectExcerptPendingGrade(input: {
      sourceId: string;
      childId: string;
      dueAt: number;
      intervalMs: number;
      now: number;
    }): boolean;
    undoDirectExcerptForChild(childId: string, at: number): { sourceId: string } | null;
  };
  readonly catalog: {
    blockedJson?: () => string;
    allTags(): Array<{ tag: string; count: number }>;
    materializedCount(kinds: string[], folderId?: string | null, containerIdsSql?: string): number;
    boundedCount(where: string, joins: string, args: unknown[], limit: number): number;
    listIds(input: {
      selectExtra: string;
      joins: string;
      where: string;
      orderBy: string;
      hasSeek: boolean;
      args: unknown[];
    }): Array<{ id: string; sortValue?: unknown }>;
    listRowsByIds(
      blocked: string,
      now: number,
      pageIds: string[],
      fromSql: string,
      stateExpr: string,
      dueExpr: string,
    ): Array<{
      id: string;
      title: string;
      kind: string;
      folderId: string | null;
      folderTitle: string | null;
      deletedAt: string | null;
      reviewReady: number;
      reviewEnabled: number;
      pushEnabled: number;
      state: string;
      dueAt: number | null;
      reps: number;
      createdAt: string;
      updatedAt: string;
    }>;
    treeRows(
      state: { sql: string; now: number; blocked: string },
      fromSql: string,
      where: string,
      kindFilter: string,
      args: unknown[],
      limit?: number,
    ): CatalogTreeRow[];
  };
  readonly directory: {
    listDeckOverrides(): Array<{ folderId: string; rawOverrides: string }>;
    hasAnyHoldCard(): boolean;
    listActiveCardHoldState(ids: readonly string[]): { cardIds: string[]; holdIds: Set<string> };
    loadNodeRows(ids: string[]): Array<{
      id: string;
      parentId: string | null;
      folderId: string | null;
      kind: string;
      position: number;
      hold: boolean;
    }>;
    listFolderSkeletonRows(): Array<{ id: string; parentId: string | null; position: number }>;
    iterateFolderCards(folderId: string): Iterable<{
      id: string;
      parentId: string | null;
      folderId: string | null;
      kind: string;
      position: number;
      hold: boolean;
    }>;
    folderHasCardKinds(folderId: string, types: string[]): boolean;
    listTreeNodesByIds(ids: string[]): TreeNode[];
    branchTimes(ids: string[]): Map<string, number>;
    iterateAllTreeNodes(): Iterable<TreeNode>;
    removalRoots(ids: string[]): Array<TreeNode & { isRoot: number }>;
    getTreeNode(id: string): TreeNode | undefined;
  };
  readonly sync: {
    appendSyncOp(kind: 'review' | 'reading' | 'study' | 'memory' | 'retired', eventId: string): void;
    touchSyncOp(kind: 'review' | 'reading' | 'study' | 'memory' | 'retired', eventId: string): void;
    maxSyncOpSeq(): number;
    readSyncOpCursor(deviceId: string, indexId: string): number;
    writeSyncOpCursor(deviceId: string, indexId: string, seq: number, now?: number): void;
    syncOpWindow(
      sinceSeq: number,
      limit: number,
      studyChanges: boolean,
    ): {
      ids: string[];
      nextSeq: number;
      more: boolean;
    };
    listSettingsByGlob(globPattern: string, orderDesc?: boolean): string[];
    rememberScheduleConflict(
      detail: {
        opId: string;
        opAt: number;
        nodeId: string;
        incoming: unknown;
        local?: unknown;
        reason?: string;
        peer?: string;
      },
      peer?: string,
      file?: string,
      peerDeviceId?: string,
    ): void;
    getReviewSchedule(nodeId: string): { state: string; due_at: number; stage: number } | undefined;
    updateReviewSchedule(input: {
      nodeId: string;
      state: string;
      dueAt: number;
      stage: number;
      dayLearning: number;
      learningStep: number;
      algorithmVersion: string | null;
      updatedAt: number;
    }): void;
    getReadingState(nodeId: string): ReadingStateRow | undefined;
    getReviewEnabled(nodeId: string): number | undefined;
    updateReadingSchedule(next: number[], nodeId: string): void;
    getReadingScheduleSummary(
      nodeId: string,
    ): { due_at: number; interval_ms: number; reps: number; last_read_at: number; enabled: number } | undefined;
    getReviewState(nodeId: string): number | undefined;
    getReadingLastReadAt(nodeId: string): number;
    upsertSyncedAsset(id: string, filename: string, mime: string, size: number, relativePath: string): void;
    listLocalChildrenRefs(nodeId: string): Array<{ id: string; title: string; kind: NodeKind }>;
  };
}

export type DomainRepository = Omit<Repository, 'db' | 'query'>;
export type HighlightFlags = Partial<HighlightVisibility>;
