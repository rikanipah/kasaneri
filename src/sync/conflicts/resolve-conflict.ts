/** 记录和交换排程裁决，校验旧冲突并应用选择结果。 */
import {
  legacyPauseSuccessor,
  orderEnrollmentDecisions,
  acceptLegacyRejoin,
  retiredConflict,
  reconciledRejoin,
} from '../op-reducers';
import { isDeepStrictEqual as equal } from 'node:util';
import { archiveScheduleConflict, scheduleConflictFile, type StoredScheduleConflict } from './conflict-store';
import { t } from '../../core/i18n';
import { callRustDomain } from '../../core/rust-core';
import type { Repository } from '../../core/model';
import { applyLeechEffect, collectSyncOps, syncedReviewColumns, type SyncConflict, type SyncOp } from '../op-reducers';
import { parseSchedule, readSchedule, sameSchedule, selectStudyChange, studyChangePrefix } from '../op-reducers';
import type { SyncConflictChoice, SyncConflictResolution } from '../../core/model';

export const conflictResolutionKey = (file: string) => `syncResolution:${file}` as const;
export const isConflictFile = (file: unknown): file is string =>
  typeof file === 'string' && /^[0-9TZ-]+_[a-f0-9]{20}\.json$/.test(file);
export interface SyncDecision {
  pair: [string, string];
  operationId: string;
  at: number;
  round?: number;
}
export const isStudyDecision = (item: SyncDecision) => item.pair.some(id => id.startsWith(studyChangePrefix));
const pairPlan = (left: string, right: string) =>
  callRustDomain<{ pair: [string, string]; decisionKey: `syncDecision:${string}` }>('planSyncDecisionPair', {
    left,
    right,
  });
const pairOf = (left: string, right: string): [string, string] => pairPlan(left, right).pair;
const decisionKey = (pair: [string, string]) => pairPlan(pair[0], pair[1]).decisionKey;
const roundOf = (decision: SyncDecision) => decision.round ?? 0;
const disputeKey = (pair: [string, string], selected: string, round: number) =>
  callRustDomain<`syncDecisionDispute:${string}`>('planSyncDecisionDisputeKey', { pair, selected, round });
type DecisionReader = { getSetting(key: ReturnType<typeof decisionKey> | ReturnType<typeof disputeKey>): unknown };
type DecisionReadPlan = {
  resolution: SyncConflictResolution | null;
  disputeKey: `syncDecisionDispute:${string}` | null;
};
function readDecision(repository: DecisionReader, localId: string, incomingId: string): DecisionReadPlan {
  const { decisionKey: key } = pairPlan(localId, incomingId);
  return callRustDomain<DecisionReadPlan>('planSyncDecisionRead', {
    localId,
    incomingId,
    decision: repository.getSetting(key),
  });
}
function activeDispute(
  repository: DecisionReader,
  current: SyncDecision,
): { local: SyncDecision; incoming: SyncDecision } | null {
  const { disputeKey: key } = callRustDomain<DecisionReadPlan>('planSyncDecisionRead', { decision: current });
  return key ? (repository.getSetting(key) as { local: SyncDecision; incoming: SyncDecision } | null) : null;
}
export function syncDecisionFor(repository: DecisionReader, conflict: SyncConflict): SyncConflictResolution | null {
  if (!conflict?.local?.id || !conflict?.incoming?.id) return null;
  return readDecision(repository, conflict.local.id, conflict.incoming.id).resolution;
}
export function collectSyncDecisions(repository: {
  readonly sync: { listSettingsByGlob(pattern: 'syncDecision:*'): string[] };
}): SyncDecision[] {
  return callRustDomain<SyncDecision[]>('planSyncDecisionCollect', {
    raw: repository.sync.listSettingsByGlob('syncDecision:*'),
  });
}
export function syncDecisionDispute(
  repository: DecisionReader,
  conflict: SyncConflict,
): { local: SyncDecision; incoming: SyncDecision } | null {
  if (!conflict?.local?.id || !conflict?.incoming?.id) return null;
  const { disputeKey: key } = readDecision(repository, conflict.local.id, conflict.incoming.id);
  return key ? (repository.getSetting(key) as { local: SyncDecision; incoming: SyncDecision } | null) : null;
}
function reviewSchedule(state: string) {
  const parsed = JSON.parse(state);
  const due = Date.parse(parsed?.dueAt ?? parsed?.due);
  const stage = Number(parsed?.state);
  if (!Number.isFinite(due) || ![0, 1, 2, 3].includes(stage)) throw Error(t('冲突中的复习排程不完整。'));
  return { state, due, stage };
}
function readingSchedule(state: unknown): number[] {
  const row =
    state && typeof state === 'object'
      ? (state as { [K in 'due_at' | 'interval_ms' | 'reps' | 'last_read_at' | 'enabled']?: unknown })
      : null;
  const values = (['due_at', 'interval_ms', 'reps', 'last_read_at', 'enabled'] as const).map(key => row?.[key]);
  if (values.some(value => typeof value !== 'number' || !Number.isFinite(value)))
    throw Error(t('冲突中的阅读排程不完整。'));
  return values as number[];
}
// 冲突双方排程选择与裁决存档分权，远端裁决不允许写本地选择记录。
function selectionAccess(db: Repository) {
  return {
    getNode: (id: string) => db.getNode(id),
    reconciledRejoin: reconciledRejoin.bind(null, db),
    selectStudyChange: selectStudyChange.bind(null, db),
    applyLeechEffect: applyLeechEffect.bind(null, db),
    syncedReviewColumns: syncedReviewColumns.bind(null, db),
    getSetting: (key: 'studySettings') => db.getSetting(key) as { dayStartHour?: unknown } | null,
    getReviewSchedule: (id: string) => db.sync.getReviewSchedule(id),
    getReadingState: (id: string) => db.sync.getReadingState(id),
    getReviewEnabled: (id: string) => db.sync.getReviewEnabled(id),
    updateReviewSchedule: (...args: Parameters<Repository['sync']['updateReviewSchedule']>) =>
      db.sync.updateReviewSchedule(...args),
    updateReadingSchedule: (...args: Parameters<Repository['sync']['updateReadingSchedule']>) =>
      db.sync.updateReadingSchedule(...args),
  };
}

type DecisionKey = ReturnType<typeof decisionKey>;
type DisputeKey = ReturnType<typeof disputeKey>;
type ResolutionKey = ReturnType<typeof conflictResolutionKey>;

function commonAccess(db: Repository) {
  return {
    transaction: <T>(run: () => T) => db.transaction(run),
    selection: selectionAccess(db),
    collectSyncOps: collectSyncOps.bind(null, db),
    saveDecision: (key: DecisionKey, event: SyncDecision) => db.setSetting(key, event),
  };
}

function incomingAccess(db: Repository) {
  return {
    ...commonAccess(db),
    getSetting: (key: DecisionKey | DisputeKey) => db.getSetting(key),
    orderEnrollmentDecisions: <T extends { pair: string[]; operationId: string }>(values: T[]) =>
      orderEnrollmentDecisions(db, values),
    saveDispute: (key: DisputeKey, value: { local: SyncDecision; incoming: SyncDecision }) => db.setSetting(key, value),
  };
}

function localAccess(db: Repository) {
  return {
    ...commonAccess(db),
    getSetting: (key: DecisionKey | DisputeKey | ResolutionKey | `syncConflictRecord:${string}`) => db.getSetting(key),
    saveResolution: (key: ResolutionKey, value: SyncConflictResolution) => db.setSetting(key, value),
    saveConflictRecord: (key: `syncConflictRecord:${string}`, value: StoredScheduleConflict) =>
      db.setSetting(key, value),
    retiredConflict: retiredConflict.bind(null, db),
    acceptLegacyRejoin: acceptLegacyRejoin.bind(null, db),
    archiveScheduleConflict: archiveScheduleConflict.bind(null, db),
  };
}

export type IncomingDecisionAccess = ReturnType<typeof incomingAccess>;
export type LocalResolutionAccess = ReturnType<typeof localAccess>;
function applySelection(
  repository: ReturnType<typeof selectionAccess>,
  incoming: SyncOp,
  local: SyncOp,
  selected: SyncOp,
): void {
  const node = repository.getNode(incoming.nodeId);
  if (!node || node.kind === 'folder') throw Error(t('卡片已删除。'));
  if (incoming.kind === 'schedule') {
    if (repository.reconciledRejoin(incoming, local)) throw Error(t('卡片的排程已变化，旧冲突不能覆盖。'));
    repository.selectStudyChange(incoming, local, selected);
    return;
  }
  const choice = selected.id === local.id ? 'local' : 'incoming';
  if (incoming.kind === 'fsrs') {
    const current = repository.getReviewSchedule(node.id);
    const onDevice = reviewSchedule(local.afterState);
    const fromPeer = reviewSchedule(incoming.afterState);
    const matches = (value: ReturnType<typeof reviewSchedule>) =>
      current?.state === value.state && current.due_at === value.due && current.stage === value.stage;
    if (node.kind !== 'cloze' || (!matches(onDevice) && !matches(fromPeer)))
      throw Error(t('卡片的复习排程已变化，旧冲突不能覆盖。'));
    const next = choice === 'local' ? onDevice : fromPeer;
    const currentOp = matches(onDevice) ? local : incoming;
    if (currentOp.id !== selected.id) repository.applyLeechEffect(currentOp, 'previous');
    const cols = repository.syncedReviewColumns(JSON.parse(next.state), selected.reviewedAt, next.due);
    repository.updateReviewSchedule({
      nodeId: node.id,
      state: next.state,
      dueAt: next.due,
      stage: cols.stage,
      dayLearning: cols.dayLearning,
      learningStep: cols.learningStep,
      algorithmVersion: selected.algorithmVersion ?? null,
      updatedAt: Date.now(),
    });
    repository.applyLeechEffect(selected);
  } else if (incoming.kind === 'reading') {
    const current = repository.getReadingState(node.id);
    const reviewEnabled = repository.getReviewEnabled(node.id);
    if (!current || (node.kind === 'cloze' && reviewEnabled)) throw Error(t('卡片的推送方式已改变。'));
    const onDevice = readingSchedule(JSON.parse(local.afterState));
    const fromPeer = readingSchedule(JSON.parse(incoming.afterState));
    const actual = readingSchedule(current);
    const matches = (value: number[]) => value.every((item, index) => item === actual[index]);
    if (!matches(onDevice) && !matches(fromPeer)) throw Error(t('卡片的阅读排程已变化，旧冲突不能覆盖。'));
    const next = choice === 'local' ? onDevice : fromPeer;
    repository.updateReadingSchedule(next, node.id);
  } else throw Error(t('无法识别冲突类型。'));
}
type ConflictWrite =
  | { type: 'decision'; key: DecisionKey; value: SyncDecision }
  | { type: 'dispute'; key: DisputeKey; value: { local: SyncDecision; incoming: SyncDecision } }
  | { type: 'resolution'; key: ResolutionKey; value: SyncConflictResolution }
  | { type: 'archive'; key: `syncConflictRecord:${string}`; value: StoredScheduleConflict }
  | { type: 'leech'; op: SyncOp; side: 'previous' | 'after' }
  | {
      type: 'reviewSchedule';
      nodeId: string;
      state: string;
      dueAt: number;
      stage: number;
      dayLearning: number;
      learningStep: number;
      algorithmVersion: string | null;
      updatedAt: number;
    }
  | { type: 'readingSchedule'; nodeId: string; next: number[] };
type ConflictDelegate = { incoming: SyncOp; local: SyncOp; selected: SyncOp; legacyRejoinCandidate?: boolean };
type WriteAccess = Pick<IncomingDecisionAccess, 'selection' | 'saveDecision'> &
  Partial<Pick<IncomingDecisionAccess, 'saveDispute'>> &
  Partial<Pick<LocalResolutionAccess, 'saveResolution' | 'saveConflictRecord'>>;
function applyConflictWrites(repository: WriteAccess, writes: ConflictWrite[] | undefined): void {
  for (const write of writes ?? []) {
    if (write.type === 'decision') repository.saveDecision(write.key, write.value);
    else if (write.type === 'dispute') repository.saveDispute!(write.key, write.value);
    else if (write.type === 'resolution') repository.saveResolution!(write.key, write.value);
    else if (write.type === 'archive') repository.saveConflictRecord!(write.key, write.value);
    else if (write.type === 'leech') repository.selection.applyLeechEffect(write.op, write.side);
    else if (write.type === 'reviewSchedule') repository.selection.updateReviewSchedule(write);
    else repository.selection.updateReadingSchedule(write.next, write.nodeId);
  }
}
function conflictState(selection: ReturnType<typeof selectionAccess>, ops: SyncOp[]) {
  const ids = [...new Set(ops.map(op => op.nodeId))];
  const each = <T>(read: (id: string) => T) => Object.fromEntries(ids.map(id => [id, read(id)])) as Record<string, T>;
  return {
    nodes: each(id => {
      const node = selection.getNode(id);
      return node ? { id: node.id, kind: node.kind } : null;
    }),
    review: each(id => selection.getReviewSchedule(id) ?? null),
    reading: each(id => selection.getReadingState(id) ?? null),
    reviewEnabled: each(id => selection.getReviewEnabled(id) ?? null),
    studySettings: selection.getSetting('studySettings') ?? null,
  };
}
const CONFLICT_ERRORS =
  '卡片已清除算法数据，旧请求已失效。|冲突选择无效。|这份记录缺少双方原始操作，无法应用。|这份冲突已经选择过。|原始操作已改变或撤销，无法应用。|同步选择格式无效。|卡片已删除。|冲突中的复习排程不完整。|卡片的复习排程已变化，旧冲突不能覆盖。|冲突中的阅读排程不完整。|卡片的推送方式已改变。|卡片的阅读排程已变化，旧冲突不能覆盖。|无法识别冲突类型。'.split(
    '|',
  );
function conflictError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const key = CONFLICT_ERRORS.find(entry => message.includes(entry));
  return key ? Error(t(key)) : error instanceof Error ? error : Error(message);
}
export function applySyncDecisions(db: Repository, values: unknown): { applied: number; errors: string[] } {
  return applyDecisions(incomingAccess(db), values);
}
type ApplyItem = { error?: string; applied?: boolean; writes?: ConflictWrite[]; delegate?: ConflictDelegate };
function applyDecisions(repository: IncomingDecisionAccess, values: unknown) {
  if (!Array.isArray(values) || values.length > 200) throw Error(t('同步选择批次无效。'));
  const ordered = repository.orderEnrollmentDecisions(values);
  const ids = ordered.flatMap(value =>
    Array.isArray(value?.pair) ? value.pair.filter((id: unknown): id is string => typeof id === 'string') : [],
  );
  const ops = repository.collectSyncOps(ids);
  const decisions: Record<string, SyncDecision | null> = {};
  const disputes: Record<string, { local: SyncDecision; incoming: SyncDecision } | null> = {};
  for (const value of ordered) {
    if (!Array.isArray(value?.pair) || value.pair.length !== 2) continue;
    if (typeof value.pair[0] !== 'string' || typeof value.pair[1] !== 'string') continue;
    const { pair, decisionKey: key } = pairPlan(value.pair[0], value.pair[1]);
    decisions[key] = repository.getSetting(key) as SyncDecision | null;
    if (typeof value.operationId === 'string') {
      const dispute = disputeKey(pair, value.operationId, value.round ?? 0);
      disputes[dispute] = repository.getSetting(dispute) as { local: SyncDecision; incoming: SyncDecision } | null;
    }
  }
  const plan = callRustDomain<{ items: ApplyItem[] }>('planConflictApplyDecisions', {
    values: ordered,
    now: Date.now(),
    decisions,
    disputes,
    ops,
    ...conflictState(repository.selection, ops),
  });
  const errors: string[] = [];
  let applied = 0;
  for (const item of plan.items) {
    if (!item.writes?.length && !item.delegate && !item.applied) {
      if (item.error) errors.push(t(item.error));
      continue;
    }
    try {
      repository.transaction(() => {
        if (item.delegate)
          applySelection(repository.selection, item.delegate.incoming, item.delegate.local, item.delegate.selected);
        applyConflictWrites(repository, item.writes);
      });
      if (item.applied) applied++;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    if (item.error) errors.push(t(item.error));
  }
  return { applied, errors: [...new Set(errors)] };
}
export function supersededPause(
  repository: Parameters<typeof legacyPauseSuccessor>[0] &
    DecisionReader & { getSetting(key: `syncConflictRecord:${string}`): unknown },
  conflict: SyncConflict,
): boolean {
  try {
    const next = legacyPauseSuccessor(repository, conflict);
    if (!next) return false;
    const { incoming, local } = next;
    const pair = pairOf(incoming.id, local.id);
    const decision = repository.getSetting(decisionKey(pair)) as SyncDecision | null;
    if (
      !decision ||
      !equal(decision.pair, pair) ||
      decision.operationId !== incoming.id ||
      !Number.isSafeInteger(roundOf(decision)) ||
      roundOf(decision) < 0 ||
      !Number.isFinite(decision.at) ||
      decision.at <= 0 ||
      activeDispute(repository, decision)
    )
      return false;
    const detail = {
      ...conflict,
      incoming,
      local,
      opId: incoming.id,
      opAt: incoming.reviewedAt,
      localAt: local.reviewedAt,
    };
    const file = scheduleConflictFile(detail);
    const record = repository.getSetting(`syncConflictRecord:${file}`) as StoredScheduleConflict | null;
    const chosen = repository.getSetting(conflictResolutionKey(file)) as SyncConflictResolution | null;
    return (
      record?.archived === true &&
      record.file === file &&
      record.at === incoming.reviewedAt &&
      equal(record.detail, detail) &&
      chosen?.choice === 'incoming' &&
      chosen.at === decision.at &&
      chosen.operationId === incoming.id
    );
  } catch {
    return false;
  }
}

type ActivityReader = { readonly sync: Pick<Repository['sync'], 'getReviewState' | 'getReadingLastReadAt'> };
type ConflictReader = ActivityReader & {
  readonly sync: Pick<Repository['sync'], 'getReviewSchedule' | 'getReadingScheduleSummary'>;
} & Parameters<typeof retiredConflict>[0] &
  Parameters<typeof reconciledRejoin>[0] &
  Parameters<typeof supersededPause>[0];

export function isObsoleteConflict(repository: ConflictReader, conflict: SyncConflict): boolean {
  const incoming = conflict?.incoming,
    local = conflict?.local;
  const nodeId = String(conflict?.nodeId || '');
  if (!nodeId || !incoming) return false;
  if (retiredConflict(repository, nodeId, incoming.id, local?.id)) return true;
  if (local && incoming.kind === 'schedule' && reconciledRejoin(repository, incoming, local)) return true;
  if (!local || incoming.kind !== local.kind) return false;
  if (incoming.kind === 'schedule' && supersededPause(repository, conflict)) return true;
  const at = Number(conflict.opAt || ('at' in conflict ? (conflict as { at?: number }).at : 0) || 0);

  if (incoming.kind === 'schedule') {
    const current = readSchedule(repository, nodeId);
    if (!current) return false;
    let a, b;
    try {
      a = parseSchedule(local.afterState);
      b = parseSchedule(incoming.afterState);
    } catch {
      return false;
    }
    if (sameSchedule(current, a) || sameSchedule(current, b)) return false;
    return latestCardActivity(repository, nodeId) > at;
  }

  if (incoming.kind === 'fsrs') {
    const row = repository.sync.getReviewSchedule(nodeId);
    if (!row) return false;
    const matches = (state: string) => {
      try {
        const value = reviewSchedule(state);
        return (
          row.state === value.state && Number(row.due_at) === value.due && Number(row.stage) === Number(value.stage)
        );
      } catch {
        return false;
      }
    };
    if (matches(local.afterState) || matches(incoming.afterState)) return false;
    return latestCardActivity(repository, nodeId) > at;
  }

  if (incoming.kind === 'reading') {
    const row = repository.sync.getReadingScheduleSummary(nodeId);
    if (!row) return false;
    const actual = readingSchedule(row);
    const matches = (state: string) => {
      try {
        return readingSchedule(JSON.parse(state)).every((item, index) => item === actual[index]);
      } catch {
        return false;
      }
    };
    if (matches(local.afterState) || matches(incoming.afterState)) return false;
    return Number(row.last_read_at || 0) > at;
  }

  return false;
}
function latestCardActivity(repository: ActivityReader, nodeId: string): number {
  let review = 0,
    reading = 0;
  try {
    const stateValue = repository.sync.getReviewState(nodeId);
    const state = JSON.parse(String(stateValue || '{}'));
    review = state?.lastReviewAt ? Date.parse(String(state.lastReviewAt)) : 0;
  } catch {
    review = 0;
  }
  try {
    reading = repository.sync.getReadingLastReadAt(nodeId);
  } catch {
    reading = 0;
  }
  return Math.max(Number.isFinite(review) ? review : 0, reading);
}

export function resolveSyncConflict(
  repository: Repository,
  file: string,
  conflict: SyncConflict,
  choice: SyncConflictChoice,
): SyncConflictResolution {
  return resolveLocal(localAccess(repository), file, conflict, choice);
}

type ResolvePlan = { result: SyncConflictResolution; writes: ConflictWrite[]; delegate?: ConflictDelegate };
function resolveLocal(
  repository: LocalResolutionAccess,
  file: string,
  conflict: SyncConflict,
  choice: SyncConflictChoice,
): SyncConflictResolution {
  const incoming = conflict?.incoming,
    local = conflict?.local;
  const retired = Boolean(incoming && repository.retiredConflict(conflict.nodeId, incoming.id, local?.id));
  const ids = [incoming?.id, local?.id].filter((id): id is string => typeof id === 'string');
  const ops = repository.collectSyncOps(ids);
  const pair = typeof incoming?.id === 'string' && typeof local?.id === 'string' ? pairOf(local.id, incoming.id) : null;
  const sharedKey = pair ? decisionKey(pair) : null;
  const shared = sharedKey ? (repository.getSetting(sharedKey) as SyncDecision | null) : null;
  const decisions: Record<string, SyncDecision | null> = sharedKey ? { [sharedKey]: shared } : {};
  const disputes: Record<string, { local: SyncDecision; incoming: SyncDecision } | null> = {};
  const dispute = shared
    ? callRustDomain<DecisionReadPlan>('planSyncDecisionRead', { decision: shared }).disputeKey
    : null;
  if (dispute)
    disputes[dispute] = repository.getSetting(dispute) as { local: SyncDecision; incoming: SyncDecision } | null;
  let plan: ResolvePlan;
  try {
    plan = callRustDomain<ResolvePlan>('planConflictResolve', {
      file,
      choice,
      conflict: conflict ?? null,
      now: Date.now(),
      retired,
      decisions,
      disputes,
      ops,
      resolution: repository.getSetting(conflictResolutionKey(file)) ?? null,
      conflictRecord: repository.getSetting(`syncConflictRecord:${file}`) ?? null,
      ...conflictState(repository.selection, ops),
    });
  } catch (error) {
    throw conflictError(error);
  }
  return repository.transaction(() => {
    if (plan.delegate) {
      const { incoming: side, local: other, selected, legacyRejoinCandidate } = plan.delegate;
      const accepted = Boolean(legacyRejoinCandidate && repository.acceptLegacyRejoin(file, conflict));
      if (!accepted) applySelection(repository.selection, side, other, selected);
    }
    applyConflictWrites(repository, plan.writes);
    return plan.result;
  });
}
