/** 增量同步操作的零 IO 纯决策状态机：去重、缺卡挂起、冲突判定与声明式副作用。 */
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

export interface SyncConflict {
  nodeId: string;
  opId: string;
  opAt: number;
  localAt: number;
  reason: 'older' | 'diverged';
  incoming: SyncOp;
  local: SyncOp | null;
  localState: unknown;
}

export interface SyncApplyResult {
  applied: number;
  skipped: number;
  deferred?: number;
  conflicts?: SyncConflict[];
  zonesChanged?: boolean;
}

export interface ParsedFsrsAfterState {
  state?: number;
  learningStep?: number;
  dueAt?: string | number;
  due?: string | number;
  lastReviewAt?: string | number;
  dayLearning?: { day?: number; count?: number; step?: number } | null;
}

export interface ParsedReadingAfterState {
  due_at?: number;
  interval_ms?: number;
  reps?: number;
  last_read_at?: number;
  enabled?: number;
  reading_position?: number | null;
}

export interface LocalCardSyncSnapshot {
  readonly nodeId: string;
  readonly ready: boolean;
  readonly purged: boolean;
  readonly alreadyAppliedLog: boolean;
  readonly canMarkUndone: boolean;
  readonly clockLimit: number;
  readonly reviewState: {
    readonly lastReviewAt: number;
    readonly rawState: unknown;
  } | null;
  readonly readingState: {
    readonly last_read_at: number;
    readonly rawState: unknown;
  } | null;
}

export interface PureConflictRecord {
  readonly nodeId: string;
  readonly op: SyncOp;
  readonly localAt: number;
  readonly localState: unknown;
  readonly reason: 'older' | 'diverged';
}

export type SyncStoreEffect =
  | { readonly type: 'remember_discarded_event'; readonly opId: string; readonly nodeId: string }
  | { readonly type: 'delete_pending_op'; readonly key: string }
  | { readonly type: 'defer_pending_op'; readonly key: string; readonly op: SyncOp }
  | { readonly type: 'insert_review_log'; readonly op: SyncOp }
  | { readonly type: 'mark_review_log_undone'; readonly opId: string; readonly undoneAt: number }
  | { readonly type: 'insert_reading_log'; readonly op: SyncOp }
  | { readonly type: 'mark_reading_log_undone'; readonly opId: string; readonly undoneAt: number }
  | {
      readonly type: 'update_review_card';
      readonly nodeId: string;
      readonly afterState: string;
      readonly after: ParsedFsrsAfterState;
      readonly dueAt: number;
      readonly algorithmVersion: string;
      readonly reviewedAt: number;
    }
  | { readonly type: 'apply_leech_effect'; readonly op: SyncOp }
  | {
      readonly type: 'update_reading_state';
      readonly nodeId: string;
      readonly dueAt: number;
      readonly intervalMs: number;
      readonly reps: number;
      readonly lastReadAt: number;
      readonly enabled: number;
      readonly readingPosition: number | null;
    }
  | { readonly type: 'raise_schedule_conflict'; readonly conflict: PureConflictRecord };

export interface PureReduceResult {
  readonly outcome: 'applied' | 'skipped' | 'deferred' | 'conflict';
  readonly effects: SyncStoreEffect[];
  readonly conflict?: PureConflictRecord;
}

export interface ParsedLeechSide {
  readonly tag: boolean;
  readonly reviewEnabled: 0 | 1;
  readonly pushEnabled: 0 | 1;
  readonly pushDueAt: number;
  readonly pushIntervalMs?: number;
  readonly pushReps?: number;
  readonly pushLastReadAt?: number | null;
}

export const pendingSyncOpKey = (id: string): string => 'syncPendingOp:' + id;

export function isValidIncomingSyncOp(
  incoming: unknown,
  studyChangePrefix: string,
  memoryPrefix: string,
): incoming is SyncOp {
  if (!incoming || typeof incoming !== 'object') return false;
  const op = incoming as Partial<SyncOp>;
  return (
    typeof op.id === 'string' &&
    /^[\w:-]{8,80}$/.test(op.id) &&
    typeof op.nodeId === 'string' &&
    Boolean(op.nodeId) &&
    typeof op.reviewedAt === 'number' &&
    Number.isFinite(op.reviewedAt) &&
    typeof op.kind === 'string' &&
    ['fsrs', 'reading', 'schedule', 'memory'].includes(op.kind) &&
    (op.kind !== 'schedule' || op.id.startsWith(studyChangePrefix)) &&
    (op.kind !== 'memory' || op.id.startsWith(memoryPrefix))
  );
}

export function previousOperationAt(op: SyncOp): number | null {
  try {
    const state = JSON.parse(op.beforeState) as { lastReviewAt?: string | number; last_read_at?: number } | null;
    if (!state || typeof state !== 'object') return null;
    const at =
      op.kind === 'fsrs'
        ? state.lastReviewAt
          ? new Date(state.lastReviewAt).getTime()
          : 0
        : Number(state.last_read_at || 0);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

export function parseLeechEffect(
  op: SyncOp,
  side: 'previous' | 'after' = 'after',
): { value: ParsedLeechSide; toggleChanged: boolean } | null {
  let effect: { previous?: Partial<ParsedLeechSide>; after?: Partial<ParsedLeechSide> } | undefined;
  try {
    effect = (JSON.parse(op.details) as { leechEffect?: typeof effect } | null)?.leechEffect;
  } catch {
    return null;
  }
  const value = effect?.[side];
  if (
    !value ||
    typeof value.tag !== 'boolean' ||
    (value.reviewEnabled !== 0 && value.reviewEnabled !== 1) ||
    (value.pushEnabled !== 0 && value.pushEnabled !== 1) ||
    typeof value.pushDueAt !== 'number' ||
    !Number.isSafeInteger(value.pushDueAt)
  )
    return null;
  return {
    value: value as ParsedLeechSide,
    toggleChanged: effect?.previous?.reviewEnabled !== effect?.after?.reviewEnabled,
  };
}

export function reduceIncomingSyncOp(snapshot: LocalCardSyncSnapshot, op: SyncOp): PureReduceResult {
  const key = pendingSyncOpKey(op.id);
  const effects: SyncStoreEffect[] = [];

  if (!snapshot.ready) {
    if (snapshot.purged) {
      effects.push({ type: 'remember_discarded_event', opId: op.id, nodeId: op.nodeId });
      effects.push({ type: 'delete_pending_op', key });
      return { outcome: 'skipped', effects };
    }
    effects.push({ type: 'defer_pending_op', key, op });
    return { outcome: 'deferred', effects };
  }

  effects.push({ type: 'delete_pending_op', key });

  if (snapshot.alreadyAppliedLog) {
    if (op.undoneAt != null && snapshot.canMarkUndone) {
      effects.push(
        op.kind === 'fsrs'
          ? { type: 'mark_review_log_undone', opId: op.id, undoneAt: op.undoneAt }
          : { type: 'mark_reading_log_undone', opId: op.id, undoneAt: op.undoneAt },
      );
      return { outcome: 'applied', effects };
    }
    return { outcome: 'skipped', effects };
  }

  if (op.kind === 'fsrs') effects.push({ type: 'insert_review_log', op });
  else if (op.kind === 'reading') effects.push({ type: 'insert_reading_log', op });

  if (op.undoneAt != null || op.reviewedAt > snapshot.clockLimit) {
    return { outcome: 'skipped', effects };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(op.afterState);
  } catch {
    return { outcome: 'skipped', effects };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { outcome: 'skipped', effects };
  }

  const base = previousOperationAt(op);
  if (op.kind === 'fsrs') {
    if (!snapshot.reviewState) return { outcome: 'skipped', effects };
    const { lastReviewAt: last, rawState } = snapshot.reviewState;
    if (op.reviewedAt <= last) {
      const conflict: PureConflictRecord = {
        nodeId: op.nodeId,
        op,
        localAt: last,
        localState: rawState,
        reason: 'older',
      };
      effects.push({ type: 'raise_schedule_conflict', conflict });
      return { outcome: 'conflict', effects, conflict };
    }
    let conflict: PureConflictRecord | undefined;
    if (base !== null && base < last) {
      conflict = { nodeId: op.nodeId, op, localAt: last, localState: rawState, reason: 'diverged' };
      effects.push({ type: 'raise_schedule_conflict', conflict });
    }
    const after = parsed as ParsedFsrsAfterState;
    const dueAt = after.dueAt
      ? new Date(after.dueAt).getTime()
      : after.due
        ? new Date(after.due).getTime()
        : op.reviewedAt;
    effects.push({
      type: 'update_review_card',
      nodeId: op.nodeId,
      afterState: op.afterState,
      after,
      dueAt,
      algorithmVersion: op.algorithmVersion || 'ts-fsrs/6.0.0:FSRS-7',
      reviewedAt: op.reviewedAt,
    });
    effects.push({ type: 'apply_leech_effect', op });
    return { outcome: 'applied', effects, ...(conflict ? { conflict } : {}) };
  }

  if (op.kind === 'reading') {
    if (!snapshot.readingState) return { outcome: 'skipped', effects };
    const { last_read_at: last, rawState } = snapshot.readingState;
    if (op.reviewedAt <= last) {
      const conflict: PureConflictRecord = {
        nodeId: op.nodeId,
        op,
        localAt: last,
        localState: rawState,
        reason: 'older',
      };
      effects.push({ type: 'raise_schedule_conflict', conflict });
      return { outcome: 'conflict', effects, conflict };
    }
    let conflict: PureConflictRecord | undefined;
    if (base !== null && base < last) {
      conflict = { nodeId: op.nodeId, op, localAt: last, localState: rawState, reason: 'diverged' };
      effects.push({ type: 'raise_schedule_conflict', conflict });
    }
    const after = parsed as ParsedReadingAfterState;
    effects.push({
      type: 'update_reading_state',
      nodeId: op.nodeId,
      dueAt: after.due_at ?? op.reviewedAt,
      intervalMs: after.interval_ms ?? 0,
      reps: after.reps ?? 0,
      lastReadAt: after.last_read_at ?? op.reviewedAt,
      enabled: after.enabled ?? 1,
      readingPosition: after.reading_position ?? null,
    });
    return { outcome: 'applied', effects, ...(conflict ? { conflict } : {}) };
  }

  return { outcome: 'skipped', effects };
}
