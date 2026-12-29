/** 待办区阅读会话行记录与端口契约定义（零 study 依赖）。 */
import type { StudySettings } from '../../core/settings';
import type { ReadingActionContext } from '../actions';
import type { PriorityChangeContext } from '../schedule';
import type { DomainRepository, Material } from '../../core/model';
import type { Schedule } from '../../sync/op-reducers';

export type ReadingRow = {
  node_id: string;
  enabled: number;
  eligible?: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
  buried_until: number;
  reading_position: number;
  revision: number;
};

export type ReadingScheduleChange = {
  id: string;
  before: Schedule;
  after: Schedule;
  /** 产生该变更的操作事件身份：回写/撤销据此区分清除前后的操作。 */
  eventId?: string;
};

export type ReadingCredential = { sessionId: string; token: string };

export interface ReadingSessionState {
  id: string;
  mode: 'reading';
  folderId: string | null;
  selectedIds?: string[];
  queue: string[];
  deferred: Set<string>;
  current: string | null;
  source: 'push' | 'tree';
  token: string;
  completed: number;
  history: string[];
  submitted: Set<string>;
  shownAt: number;
  dayStart: number;
}

export type ReadingSubmission = { sessionId: string; token: string; revision: number };

export interface ReadonlyReadingSessionView {
  readonly id: string;
  readonly mode: 'reading';
  readonly folderId: string | null;
  readonly queue: readonly string[];
  readonly current: string | null;
  readonly history: readonly string[];
}

// 阅读动作和优先度调整共用外层事务。只追加会话需要的节点查询和优先度记录。
type SessionRepository = Pick<DomainRepository, 'transaction'> & {
  getNode(id: string): Material | null;
  readonly reading: Readonly<
    Pick<DomainRepository['reading'], 'getNodeParentPriority' | 'recordPriorityChange' | 'isPendingExcerptGrade'>
  >;
} & ReadingActionContext['repository'] &
  PriorityChangeContext['repository'];

export interface ReadingSessionPort {
  readonly settings: () => StudySettings;
  readonly now: () => number;
  readonly folders: {
    has(folderId: string): boolean;
    title(folderId: string): string;
    inSubtree(nodeFolderId: string | null, sessionFolderId: string): boolean;
  };
  readonly store: {
    readonly repository: SessionRepository;
    isReviewCardEnabled(id: string): boolean;
    isNodePushReady(id: string): boolean;
    isReadingDismissed(id: string): boolean;
    getRawReadingStateRow(id: string): ReadingRow | undefined;
    getReviewDeckId(id: string): string;
    nextReadingDueAt(folderId: string | null): number | null;
    updateReadingPosition(id: string, position: number): void;
    updateNodePriority(id: string, priority: number | null): boolean;
    applyLaterRule(id: string, now: number): { added: boolean; holdEvent?: string } | undefined;
    withOperationSnapshot(id: string, before: ReadingRow): object;
    insertStudyOperation(input: {
      nodeId: string;
      eventId: string;
      sessionId: string;
      kind: 'reading';
      now: number;
      before: object;
      after: ReadingRow;
    }): void;
    appendReadingOp(eventId: string): void;
    recordPriorityHistory(id: string, at: number, eventId: string, undo: boolean): void;
    readSchedule(id: string): Schedule | null;
    recordTagChange(id: string, at: number, before: Schedule, after: Schedule): void;
    undoPauseSchedule(change: ReadingScheduleChange): boolean;
    undoBurySchedule(change: ReadingScheduleChange, message: string): void;
  };
  readonly queue: {
    candidates(folderId: string | null, deferred?: ReadonlySet<string>, probeOtherThan?: string): string[];
    sessionCounts(folderId: string | null): { new: number; learning: number; review: number; readingDue: number };
    hasReadingQuota(session: { folderId: string | null }, folderId: string | null, dueAt: number): boolean;
    shouldCleanupBuried(now: number, dayStartHour: number): boolean;
    invalidate(): void;
    beginReadingMutation?: () => string | null;
    finishReadingMutation?: (input: {
      preStamp: string | null;
      now: number;
      dayStart: number;
      folderId: string | null;
      before: ReadingRow | undefined;
      after: ReadingRow | undefined;
    }) => boolean;
    subscribeInvalidation?: (listener: () => void) => () => void;
  };
  readonly lifecycle: {
    register(id: string): void;
    buryCard(id: string): ReadingScheduleChange;
    setEnabled(id: string, on: boolean, mode?: 'preserve' | 'new'): ReadingScheduleChange | null;
    restoreEnabledBatch(changes: ReadingScheduleChange[], undo: boolean): void;
    cleanupExpiredBuriedTags(now: number): void;
  };
}
